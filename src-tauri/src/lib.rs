use serde::Serialize;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::Manager;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopRuntimeInfo {
    platform: String,
    arch: String,
    app_version: String,
    data_dir: String,
    storage_dir: String,
    backups_dir: String,
    llm_proxy_enabled: bool,
}

/// Encodes an arbitrary storage key into a safe, collision-free filename
/// compatible with Windows, macOS, and Linux filesystems.
fn sanitize_key(key: &str) -> Result<String, String> {
    let trimmed = key.trim();
    if trimmed.is_empty() {
        return Err("存储键名不能为空".to_string());
    }
    if trimmed.len() > 256 {
        return Err("存储键名过长（最多 256 字符）".to_string());
    }

    let mut encoded = String::with_capacity(trimmed.len() + 16);
    for &byte in trimmed.as_bytes() {
        if byte.is_ascii_alphanumeric() || byte == b'-' {
            encoded.push(byte as char);
        } else if byte == b'_' {
            encoded.push_str("__");
        } else {
            encoded.push_str(&format!("_{byte:02x}"));
        }
    }

    Ok(format!("data_{encoded}.json"))
}

/// Sanitizes a user-supplied backup filename to prevent path traversal,
/// remove characters disallowed on Windows/macOS/Linux, and guarantee a `.json` suffix.
fn sanitize_backup_filename(filename: &str) -> Result<String, String> {
    let trimmed = filename.trim();
    if trimmed.is_empty() {
        return Err("备份文件名不能为空".to_string());
    }

    let leaf = trimmed
        .rsplit(['/', '\\'])
        .find(|segment| !segment.is_empty())
        .unwrap_or("");

    if leaf.is_empty() || leaf == "." || leaf == ".." {
        return Err("备份文件名无效".to_string());
    }

    let stem_raw = match leaf.len().checked_sub(5).and_then(|idx| leaf.get(idx..)) {
        Some(tail) if tail.eq_ignore_ascii_case(".json") => &leaf[..leaf.len() - 5],
        _ => leaf,
    };

    let collapsed = stem_raw.replace("..", "_");
    let mut safe = String::with_capacity(collapsed.len());
    for ch in collapsed.chars() {
        let forbidden = matches!(
            ch,
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\0'
        ) || ch.is_control();
        if forbidden {
            safe.push('_');
        } else {
            safe.push(ch);
        }
    }

    let cleaned = safe.trim_matches(|c: char| c.is_whitespace() || c == '.');
    if cleaned.is_empty() || cleaned.chars().all(|c| c == '_') {
        return Err("备份文件名不包含有效字符".to_string());
    }

    let truncated: String = cleaned.chars().take(120).collect();
    let final_stem = truncated.trim_end_matches(|c: char| c.is_whitespace() || c == '.');
    if final_stem.is_empty() || final_stem.chars().all(|c| c == '_') {
        return Err("备份文件名不包含有效字符".to_string());
    }

    Ok(format!("{final_stem}.json"))
}

/// Atomically writes UTF-8 content to `target_path` via a same-directory temporary file
/// followed by rename (retried up to 3 times with 30ms delay for Windows NTFS locks,
/// falling back to copy + cleanup if rename still fails).
fn atomic_write_file(target_path: &Path, content: &str) -> Result<(), String> {
    let parent = target_path
        .parent()
        .ok_or_else(|| "无效的数据文件路径".to_string())?;
    let file_name = target_path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "无效的数据文件名".to_string())?;
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp_path = parent.join(format!(
        ".{file_name}.{}.{nonce}.tmp",
        std::process::id()
    ));

    let write_result = (|| -> Result<(), String> {
        let mut file =
            fs::File::create(&tmp_path).map_err(|e| format!("创建临时数据文件失败: {e}"))?;
        file.write_all(content.as_bytes())
            .map_err(|e| format!("写入临时数据文件失败: {e}"))?;
        file.sync_all()
            .map_err(|e| format!("刷新临时数据文件失败: {e}"))?;
        Ok(())
    })();

    if let Err(err) = write_result {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    let mut last_rename_err = None;
    for attempt in 0..4 {
        match fs::rename(&tmp_path, target_path) {
            Ok(()) => return Ok(()),
            Err(err) => {
                last_rename_err = Some(err);
                if attempt < 3 {
                    thread::sleep(Duration::from_millis(30));
                }
            }
        }
    }

    // Fallback when transient antivirus / indexer file locks on Windows NTFS block atomic rename
    if let Err(copy_err) = fs::copy(&tmp_path, target_path) {
        let _ = fs::remove_file(&tmp_path);
        let rename_msg = last_rename_err
            .map(|e| e.to_string())
            .unwrap_or_else(|| "unknown error".to_string());
        return Err(format!(
            "提交本地数据文件失败（重命名失败: {rename_msg}; 兜底复制失败: {copy_err}）"
        ));
    }
    let _ = fs::remove_file(&tmp_path);
    Ok(())
}

fn resolve_data_file_path(
    app: &tauri::AppHandle,
    key: &str,
    create_dir: bool,
) -> Result<PathBuf, String> {
    let file_name = sanitize_key(key)?;
    let base_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法获取应用数据目录: {e}"))?;
    let storage_dir = base_dir.join("storage");
    if create_dir {
        fs::create_dir_all(&storage_dir).map_err(|e| format!("无法创建应用存储目录: {e}"))?;
    }
    Ok(storage_dir.join(file_name))
}

fn validate_http_url(url: &str) -> Result<&str, String> {
    let trimmed = url.trim();
    if trimmed.starts_with("https://") || trimmed.starts_with("http://") {
        Ok(trimmed)
    } else {
        Err("无效的接口地址：仅支持 http:// 或 https://".to_string())
    }
}

/// Proxies an OpenAI-compatible JSON POST request natively from Rust to avoid
/// browser CORS restrictions in the desktop application.
#[tauri::command]
async fn llm_proxy_request(
    url: String,
    api_key: String,
    body_json: String,
    timeout_ms: u64,
) -> Result<String, String> {
    let trimmed_url = validate_http_url(&url)?;

    let _: serde_json::Value = serde_json::from_str(&body_json)
        .map_err(|e| format!("请求体 JSON 格式无效: {e}"))?;

    let effective_timeout_ms = timeout_ms.clamp(1_000, 120_000);
    let timeout = Duration::from_millis(effective_timeout_ms);

    let client = reqwest::Client::builder()
        .timeout(timeout)
        .build()
        .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))?;

    let mut request = client
        .post(trimmed_url)
        .header("Content-Type", "application/json")
        .body(body_json);

    let trimmed_key = api_key.trim();
    if !trimmed_key.is_empty() {
        request = request.header("Authorization", format!("Bearer {trimmed_key}"));
    }

    let response = tokio::time::timeout(timeout, request.send())
        .await
        .map_err(|_| format!("大模型请求超时（超过 {effective_timeout_ms}ms）"))?
        .map_err(|e| {
            if e.is_timeout() {
                format!("大模型请求超时（超过 {effective_timeout_ms}ms）")
            } else if e.is_connect() {
                format!("无法连接到大模型服务: {e}")
            } else {
                format!("网络请求失败: {e}")
            }
        })?;

    let status = response.status();
    let response_text = tokio::time::timeout(timeout, response.text())
        .await
        .map_err(|_| format!("读取大模型响应超时（超过 {effective_timeout_ms}ms）"))?
        .map_err(|e| format!("读取响应内容失败: {e}"))?;

    if !status.is_success() {
        let preview: String = response_text.chars().take(400).collect();
        let reason = status.canonical_reason().unwrap_or("Error");
        return Err(format!("HTTP {} {}: {}", status.as_u16(), reason, preview));
    }

    Ok(response_text)
}

/// Fetches available LLM models from an OpenAI-compatible `/models` endpoint
/// natively from Rust to avoid browser CORS restrictions on desktop and mobile.
#[tauri::command]
async fn llm_fetch_models(
    url: String,
    api_key: String,
    timeout_ms: u64,
) -> Result<String, String> {
    let trimmed_url = validate_http_url(&url)?;

    let effective_timeout_ms = timeout_ms.clamp(1_000, 30_000);
    let timeout = Duration::from_millis(effective_timeout_ms);

    let client = reqwest::Client::builder()
        .timeout(timeout)
        .build()
        .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))?;

    let mut request = client
        .get(trimmed_url)
        .header("Accept", "application/json");

    let trimmed_key = api_key.trim();
    if !trimmed_key.is_empty() {
        request = request.header("Authorization", format!("Bearer {trimmed_key}"));
    }

    let response = tokio::time::timeout(timeout, request.send())
        .await
        .map_err(|_| format!("获取模型列表超时（超过 {effective_timeout_ms}ms）"))?
        .map_err(|e| {
            if e.is_timeout() {
                format!("获取模型列表超时（超过 {effective_timeout_ms}ms）")
            } else if e.is_connect() {
                format!("无法连接到大模型服务: {e}")
            } else {
                format!("获取模型列表网络请求失败: {e}")
            }
        })?;

    let status = response.status();
    let response_text = tokio::time::timeout(timeout, response.text())
        .await
        .map_err(|_| format!("读取模型列表响应超时（超过 {effective_timeout_ms}ms）"))?
        .map_err(|e| format!("读取模型列表响应失败: {e}"))?;

    if !status.is_success() {
        let preview: String = response_text.chars().take(400).collect();
        let reason = status.canonical_reason().unwrap_or("Error");
        if preview.trim().is_empty() {
            return Err(format!("获取模型列表失败：HTTP {} {}", status.as_u16(), reason));
        }
        return Err(format!(
            "获取模型列表失败：HTTP {} {}：{}",
            status.as_u16(),
            reason,
            preview
        ));
    }

    Ok(response_text)
}

/// Reads a UTF-8 data file from the application's local data directory.
#[tauri::command]
fn read_local_data(key: String, app: tauri::AppHandle) -> Result<Option<String>, String> {
    let path = resolve_data_file_path(&app, &key, false)?;
    if !path.exists() {
        return Ok(None);
    }
    let content = fs::read_to_string(&path).map_err(|e| format!("读取本地数据失败: {e}"))?;
    Ok(Some(content))
}

/// Atomically writes a UTF-8 data file to the application's local data directory
/// using a same-directory temporary file followed by rename (with Windows NTFS retry/fallback).
#[tauri::command]
fn write_local_data(key: String, content: String, app: tauri::AppHandle) -> Result<(), String> {
    let target_path = resolve_data_file_path(&app, &key, true)?;
    atomic_write_file(&target_path, &content)
}

/// Deletes a data file from the application's local data directory if it exists.
#[tauri::command]
fn delete_local_data(key: String, app: tauri::AppHandle) -> Result<(), String> {
    let path = resolve_data_file_path(&app, &key, false)?;
    if !path.exists() {
        return Ok(());
    }
    fs::remove_file(&path).map_err(|e| format!("删除本地数据失败: {e}"))?;
    Ok(())
}

/// Returns desktop runtime metadata and local storage paths.
#[tauri::command]
fn get_desktop_info(app: tauri::AppHandle) -> Result<DesktopRuntimeInfo, String> {
    let base_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法获取应用数据目录: {e}"))?;
    let storage_dir = base_dir.join("storage");
    let backups_dir = base_dir.join("backups");

    Ok(DesktopRuntimeInfo {
        platform: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        app_version: app.package_info().version.to_string(),
        data_dir: base_dir.to_string_lossy().to_string(),
        storage_dir: storage_dir.to_string_lossy().to_string(),
        backups_dir: backups_dir.to_string_lossy().to_string(),
        llm_proxy_enabled: true,
    })
}

/// Ensures the application data and storage directories exist and opens the data directory
/// in the native OS file manager on desktop platforms (on Android/iOS, returns the path directly).
#[tauri::command]
fn open_data_dir(app: tauri::AppHandle) -> Result<String, String> {
    let base_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法获取应用数据目录: {e}"))?;
    let storage_dir = base_dir.join("storage");
    fs::create_dir_all(&storage_dir).map_err(|e| format!("无法创建应用数据目录: {e}"))?;

    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(&base_dir)
            .spawn()
            .map_err(|e| format!("无法打开资源管理器: {e}"))?;
    }

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&base_dir)
            .spawn()
            .map_err(|e| format!("无法打开访达: {e}"))?;
    }

    #[cfg(all(
        unix,
        not(target_os = "macos"),
        not(target_os = "android"),
        not(target_os = "ios")
    ))]
    {
        std::process::Command::new("xdg-open")
            .arg(&base_dir)
            .spawn()
            .map_err(|e| format!("无法打开文件管理器: {e}"))?;
    }

    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        // Mobile platforms do not expose a desktop file manager; return the data directory path directly.
    }

    Ok(base_dir.to_string_lossy().to_string())
}

/// Atomically writes a JSON backup snapshot into `app_data_dir/backups/<safe_name>`
/// and returns the full file path.
#[tauri::command]
fn save_backup_snapshot(
    filename: String,
    content: String,
    app: tauri::AppHandle,
) -> Result<String, String> {
    let safe_name = sanitize_backup_filename(&filename)?;
    if content.trim().is_empty() {
        return Err("备份内容不能为空".to_string());
    }

    let base_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法获取应用数据目录: {e}"))?;
    let backups_dir = base_dir.join("backups");
    fs::create_dir_all(&backups_dir).map_err(|e| format!("无法创建备份目录: {e}"))?;

    let target_path = backups_dir.join(safe_name);
    atomic_write_file(&target_path, &content)?;
    Ok(target_path.to_string_lossy().to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            llm_proxy_request,
            llm_fetch_models,
            read_local_data,
            write_local_data,
            delete_local_data,
            get_desktop_info,
            open_data_dir,
            save_backup_snapshot,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_key_encodes_safely_and_avoids_collisions() {
        assert_eq!(
            sanitize_key("smart-schedule:state").unwrap(),
            "data_smart-schedule_3astate.json"
        );
        assert_eq!(
            sanitize_key("key_with_underscore").unwrap(),
            "data_key__with__underscore.json"
        );
        assert_ne!(
            sanitize_key("a_b").unwrap(),
            sanitize_key("a:b").unwrap()
        );
        assert!(sanitize_key("").is_err());
        assert!(sanitize_key("   ").is_err());
        assert!(sanitize_key(&"k".repeat(257)).is_err());
    }

    #[test]
    fn sanitize_backup_filename_strips_traversal_and_enforces_json_suffix() {
        assert_eq!(
            sanitize_backup_filename("smart-schedule-backup-2026-01-01").unwrap(),
            "smart-schedule-backup-2026-01-01.json"
        );
        assert_eq!(
            sanitize_backup_filename("backup.JSON").unwrap(),
            "backup.json"
        );
        assert_eq!(
            sanitize_backup_filename("../../etc/passwd").unwrap(),
            "passwd.json"
        );
        assert_eq!(
            sanitize_backup_filename("..\\..\\windows\\snap.json").unwrap(),
            "snap.json"
        );
        assert_eq!(
            sanitize_backup_filename("my:bad*file?name<1>|2").unwrap(),
            "my_bad_file_name_1__2.json"
        );
        assert_eq!(
            sanitize_backup_filename("课表备份").unwrap(),
            "课表备份.json"
        );
        assert_eq!(
            sanitize_backup_filename("课表备份.json").unwrap(),
            "课表备份.json"
        );
        assert!(sanitize_backup_filename("").is_err());
        assert!(sanitize_backup_filename("   ").is_err());
        assert!(sanitize_backup_filename(".").is_err());
        assert!(sanitize_backup_filename("..").is_err());
        assert!(sanitize_backup_filename("...").is_err());
        assert!(sanitize_backup_filename("../../../").is_err());
        assert!(sanitize_backup_filename(".json").is_err());
    }

    #[test]
    fn atomic_write_file_creates_and_replaces_content() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let test_path = std::env::temp_dir().join(format!(
            "smart_schedule_atomic_test_{}_{nonce}.json",
            std::process::id()
        ));

        atomic_write_file(&test_path, r#"{"version":1}"#).unwrap();
        assert_eq!(fs::read_to_string(&test_path).unwrap(), r#"{"version":1}"#);

        atomic_write_file(&test_path, r#"{"version":2}"#).unwrap();
        assert_eq!(fs::read_to_string(&test_path).unwrap(), r#"{"version":2}"#);

        let _ = fs::remove_file(&test_path);
    }

    #[test]
    fn validate_http_url_accepts_http_and_https_only() {
        assert_eq!(
            validate_http_url("  https://api.deepseek.com/v1/models  ").unwrap(),
            "https://api.deepseek.com/v1/models"
        );
        assert_eq!(
            validate_http_url("http://localhost:11434/v1/models").unwrap(),
            "http://localhost:11434/v1/models"
        );
        assert!(validate_http_url("").is_err());
        assert!(validate_http_url("ftp://example.com/models").is_err());
        assert!(validate_http_url("file:///etc/passwd").is_err());
    }
}

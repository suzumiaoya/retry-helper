use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::Manager;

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

/// Proxies an OpenAI-compatible JSON POST request natively from Rust to avoid
/// browser CORS restrictions in the desktop application.
#[tauri::command]
async fn llm_proxy_request(
    url: String,
    api_key: String,
    body_json: String,
    timeout_ms: u64,
) -> Result<String, String> {
    let trimmed_url = url.trim();
    if !(trimmed_url.starts_with("https://") || trimmed_url.starts_with("http://")) {
        return Err("无效的接口地址：仅支持 http:// 或 https://".to_string());
    }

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
/// using a same-directory temporary file followed by rename.
#[tauri::command]
fn write_local_data(key: String, content: String, app: tauri::AppHandle) -> Result<(), String> {
    let target_path = resolve_data_file_path(&app, &key, true)?;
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

    if let Err(e) = fs::rename(&tmp_path, &target_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("提交本地数据文件失败: {e}"));
    }

    Ok(())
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            llm_proxy_request,
            read_local_data,
            write_local_data,
            delete_local_data,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

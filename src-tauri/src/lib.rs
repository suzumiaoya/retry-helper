use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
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

#[derive(Debug, Clone, Deserialize)]
struct GitHubReleaseAsset {
    name: String,
    browser_download_url: String,
    size: u64,
}

#[derive(Debug, Clone, Deserialize)]
struct GitHubLatestRelease {
    tag_name: String,
    html_url: String,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    assets: Vec<GitHubReleaseAsset>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct GitHubReleaseCheckResult {
    current_version: String,
    latest_version: String,
    has_update: bool,
    release_url: String,
    release_notes: String,
    published_at: Option<String>,
    download_url: Option<String>,
    asset_name: Option<String>,
    asset_size: Option<u64>,
    platform: String,
    arch: String,
}

const GITHUB_LATEST_RELEASE_API_URL: &str =
    "https://api.github.com/repos/suzumiaoya/retry-helper/releases/latest";

fn strip_version_prefix(raw: &str) -> String {
    let trimmed = raw.trim();
    let stripped = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    stripped
        .split('+')
        .next()
        .unwrap_or(stripped)
        .trim()
        .to_string()
}

fn parse_semver(raw: &str) -> ((u64, u64, u64), Option<String>) {
    let normalized = strip_version_prefix(raw);
    let (core_str, pre_str) = match normalized.split_once('-') {
        Some((core, pre)) => {
            let trimmed_pre = pre.trim();
            (
                core,
                if trimmed_pre.is_empty() {
                    None
                } else {
                    Some(trimmed_pre.to_string())
                },
            )
        }
        None => (normalized.as_str(), None),
    };

    let mut parts = core_str.split('.').map(|segment| {
        let digits: String = segment
            .trim()
            .chars()
            .take_while(|c| c.is_ascii_digit())
            .collect();
        digits.parse::<u64>().unwrap_or(0)
    });

    let major = parts.next().unwrap_or(0);
    let minor = parts.next().unwrap_or(0);
    let patch = parts.next().unwrap_or(0);
    ((major, minor, patch), pre_str)
}

/// Compares two SemVer strings (`current` vs `latest`), stripping leading `v`/`V` and
/// build metadata (`+...`), comparing `major.minor.patch` numerically, and ordering
/// prerelease identifiers per SemVer 2.0.0.
fn compare_semver(current: &str, latest: &str) -> Ordering {
    let (cur_core, cur_pre) = parse_semver(current);
    let (lat_core, lat_pre) = parse_semver(latest);

    match cur_core.cmp(&lat_core) {
        Ordering::Equal => match (cur_pre, lat_pre) {
            (None, None) => Ordering::Equal,
            (None, Some(_)) => Ordering::Greater,
            (Some(_), None) => Ordering::Less,
            (Some(a), Some(b)) => {
                let a_ids: Vec<&str> = a.split('.').collect();
                let b_ids: Vec<&str> = b.split('.').collect();
                for (ai, bi) in a_ids.iter().zip(b_ids.iter()) {
                    let ord = match (ai.parse::<u64>(), bi.parse::<u64>()) {
                        (Ok(an), Ok(bn)) => an.cmp(&bn),
                        (Ok(_), Err(_)) => Ordering::Less,
                        (Err(_), Ok(_)) => Ordering::Greater,
                        (Err(_), Err(_)) => ai.cmp(bi),
                    };
                    if ord != Ordering::Equal {
                        return ord;
                    }
                }
                a_ids.len().cmp(&b_ids.len())
            }
        },
        other => other,
    }
}

/// Selects the best downloadable installer asset for a given OS and CPU architecture,
/// ignoring `.sig` updater signature files.
fn select_release_asset<'a>(
    assets: &'a [GitHubReleaseAsset],
    os: &str,
    arch: &str,
) -> Option<&'a GitHubReleaseAsset> {
    let os_norm = os.trim().to_ascii_lowercase();
    let arch_norm = arch.trim().to_ascii_lowercase();

    let candidates: Vec<(&'a GitHubReleaseAsset, String)> = assets
        .iter()
        .map(|asset| (asset, asset.name.to_ascii_lowercase()))
        .filter(|(_, lower)| !lower.ends_with(".sig"))
        .collect();

    let find_first = |pred: &dyn Fn(&str) -> bool| -> Option<&'a GitHubReleaseAsset> {
        candidates
            .iter()
            .find(|(_, lower)| pred(lower))
            .map(|(asset, _)| *asset)
    };

    match os_norm.as_str() {
        "android" => find_first(&|n| {
            n.ends_with(".apk") && (n.contains("arm64") || n.contains("aarch64"))
        })
        .or_else(|| find_first(&|n| n.ends_with(".apk"))),

        "windows" => find_first(&|n| n.ends_with("setup.exe"))
            .or_else(|| find_first(&|n| n.ends_with(".msi")))
            .or_else(|| find_first(&|n| n.ends_with(".exe"))),

        "macos" => {
            let arch_match = if arch_norm == "aarch64" || arch_norm == "arm64" {
                find_first(&|n| {
                    n.ends_with(".dmg") && (n.contains("aarch64") || n.contains("arm64"))
                })
            } else if arch_norm == "x86_64" || arch_norm == "x64" {
                find_first(&|n| {
                    n.ends_with(".dmg")
                        && (n.contains("x64") || n.contains("x86_64") || n.contains("intel"))
                })
            } else {
                None
            };

            arch_match
                .or_else(|| find_first(&|n| n.ends_with(".dmg") && n.contains("universal")))
                .or_else(|| find_first(&|n| n.ends_with(".dmg")))
        }

        "linux" => find_first(&|n| n.ends_with(".appimage"))
            .or_else(|| find_first(&|n| n.ends_with(".deb")))
            .or_else(|| find_first(&|n| n.ends_with(".rpm"))),

        _ => None,
    }
}

/// Checks GitHub's latest release API natively from Rust (used on Android and as
/// a desktop fallback when Tauri's signed updater manifest is unavailable).
#[tauri::command]
async fn check_github_release(app: tauri::AppHandle) -> Result<GitHubReleaseCheckResult, String> {
    let timeout = Duration::from_secs(12);
    let client = reqwest::Client::builder()
        .timeout(timeout)
        .build()
        .map_err(|e| format!("初始化 HTTP 客户端失败: {e}"))?;

    let user_agent = concat!("SmartSchedule/", env!("CARGO_PKG_VERSION"));
    let request = client
        .get(GITHUB_LATEST_RELEASE_API_URL)
        .header("User-Agent", user_agent)
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28");

    let response = tokio::time::timeout(timeout, request.send())
        .await
        .map_err(|_| "检查更新请求超时（超过 12 秒）".to_string())?
        .map_err(|e| {
            if e.is_timeout() {
                "检查更新请求超时（超过 12 秒）".to_string()
            } else if e.is_connect() {
                format!("无法连接到 GitHub 更新服务器: {e}")
            } else {
                format!("检查更新网络请求失败: {e}")
            }
        })?;

    let status = response.status();
    let response_text = tokio::time::timeout(timeout, response.text())
        .await
        .map_err(|_| "读取更新信息响应超时".to_string())?
        .map_err(|e| format!("读取更新信息失败: {e}"))?;

    if !status.is_success() {
        let code = status.as_u16();
        if code == 404 {
            return Err("尚未找到已发布的正式版本".to_string());
        }
        if code == 403 || code == 429 {
            return Err("GitHub API 请求频率受限，请稍后再试或前往发布页查看".to_string());
        }
        let reason = status.canonical_reason().unwrap_or("Error");
        return Err(format!("获取最新版本失败：HTTP {code} {reason}"));
    }

    let release: GitHubLatestRelease = serde_json::from_str(&response_text)
        .map_err(|e| format!("解析 GitHub Release 信息失败: {e}"))?;

    let current_version = strip_version_prefix(&app.package_info().version.to_string());
    let latest_version = strip_version_prefix(&release.tag_name);
    let has_update = compare_semver(&current_version, &latest_version) == Ordering::Less;

    let platform = std::env::consts::OS.to_string();
    let arch = std::env::consts::ARCH.to_string();
    let matched_asset = select_release_asset(&release.assets, &platform, &arch);

    Ok(GitHubReleaseCheckResult {
        current_version,
        latest_version,
        has_update,
        release_url: release.html_url,
        release_notes: release.body.unwrap_or_default().trim().to_string(),
        published_at: release.published_at,
        download_url: matched_asset.map(|a| a.browser_download_url.clone()),
        asset_name: matched_asset.map(|a| a.name.clone()),
        asset_size: matched_asset.map(|a| a.size),
        platform,
        arch,
    })
}

/// Opens a validated HTTP(S) URL using the native desktop OS launcher.
/// On mobile platforms, returns an explicit error so the frontend falls back to `window.open`.
#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let trimmed = validate_http_url(&url)?;
    if trimmed.chars().any(|c| c.is_control()) {
        return Err("无效的外部链接：包含非法控制字符".to_string());
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        std::process::Command::new("cmd")
            .args(["/C", "start", "", trimmed])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("无法打开外部链接: {e}"))?;
        Ok(())
    }

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(trimmed)
            .spawn()
            .map_err(|e| format!("无法打开外部链接: {e}"))?;
        Ok(())
    }

    #[cfg(all(
        unix,
        not(target_os = "macos"),
        not(target_os = "android"),
        not(target_os = "ios")
    ))]
    {
        std::process::Command::new("xdg-open")
            .arg(trimmed)
            .spawn()
            .map_err(|e| format!("无法打开外部链接: {e}"))?;
        Ok(())
    }

    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = trimmed;
        Err("移动端请使用系统浏览器打开外部链接".to_string())
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init());

    builder
        .invoke_handler(tauri::generate_handler![
            llm_proxy_request,
            llm_fetch_models,
            read_local_data,
            write_local_data,
            delete_local_data,
            get_desktop_info,
            open_data_dir,
            save_backup_snapshot,
            check_github_release,
            open_external_url,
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

    #[test]
    fn compare_semver_handles_numeric_prefixes_and_prereleases() {
        assert_eq!(compare_semver("1.1.1", "1.2.0"), Ordering::Less);
        assert_eq!(compare_semver("1.2.0", "1.1.1"), Ordering::Greater);
        assert_eq!(compare_semver("v1.2.0", "1.2.0"), Ordering::Equal);
        assert_eq!(compare_semver("V1.2.1", "v1.2.0"), Ordering::Greater);
        assert_eq!(compare_semver("1.2.0", "1.10.0"), Ordering::Less);
        assert_eq!(compare_semver("1.2.0+build.1", "1.2.0+build.99"), Ordering::Equal);
        assert_eq!(compare_semver("1.2.0-beta.1", "1.2.0"), Ordering::Less);
        assert_eq!(compare_semver("1.2.0", "1.2.0-rc.1"), Ordering::Greater);
        assert_eq!(compare_semver("1.2.0-alpha.1", "1.2.0-beta.1"), Ordering::Less);
        assert_eq!(compare_semver("1.2.0-beta.2", "1.2.0-beta.10"), Ordering::Less);
        assert_eq!(compare_semver("1.2.0-alpha", "1.2.0-alpha.1"), Ordering::Less);
    }

    fn make_asset(name: &str) -> GitHubReleaseAsset {
        GitHubReleaseAsset {
            name: name.to_string(),
            browser_download_url: format!(
                "https://github.com/suzumiaoya/retry-helper/releases/download/v1.2.0/{name}"
            ),
            size: 1024,
        }
    }

    #[test]
    fn select_release_asset_matches_all_four_platforms() {
        let full_assets = vec![
            make_asset("SmartSchedule_1.2.0_x64-setup.exe.sig"),
            make_asset("SmartSchedule_1.2.0_x64_en-US.msi"),
            make_asset("SmartSchedule_1.2.0_x64-setup.exe"),
            make_asset("SmartSchedule_1.2.0_aarch64.dmg"),
            make_asset("SmartSchedule_1.2.0_x64.dmg"),
            make_asset("SmartSchedule_aarch64.app.tar.gz.sig"),
            make_asset("SmartSchedule_1.2.0_amd64.AppImage.sig"),
            make_asset("SmartSchedule_1.2.0_amd64.deb"),
            make_asset("SmartSchedule_1.2.0_amd64.AppImage"),
            make_asset("SmartSchedule-1.2.0-1.x86_64.rpm"),
            make_asset("SmartSchedule-android-universal-v1.2.0.apk"),
            make_asset("SmartSchedule-android-arm64-v1.2.0.apk"),
        ];

        // Android prefers arm64/aarch64 apk, falls back to any apk
        assert_eq!(
            select_release_asset(&full_assets, "android", "aarch64")
                .unwrap()
                .name,
            "SmartSchedule-android-arm64-v1.2.0.apk"
        );
        let android_fallback = vec![make_asset("SmartSchedule-universal.apk")];
        assert_eq!(
            select_release_asset(&android_fallback, "android", "aarch64")
                .unwrap()
                .name,
            "SmartSchedule-universal.apk"
        );

        // Windows prefers setup.exe over msi, ignores .sig
        assert_eq!(
            select_release_asset(&full_assets, "windows", "x86_64")
                .unwrap()
                .name,
            "SmartSchedule_1.2.0_x64-setup.exe"
        );
        let msi_only = vec![make_asset("SmartSchedule_1.2.0_x64.msi")];
        assert_eq!(
            select_release_asset(&msi_only, "windows", "x86_64")
                .unwrap()
                .name,
            "SmartSchedule_1.2.0_x64.msi"
        );

        // macOS matches architecture-specific DMG first, falls back to any DMG
        assert_eq!(
            select_release_asset(&full_assets, "macos", "aarch64")
                .unwrap()
                .name,
            "SmartSchedule_1.2.0_aarch64.dmg"
        );
        assert_eq!(
            select_release_asset(&full_assets, "macos", "x86_64")
                .unwrap()
                .name,
            "SmartSchedule_1.2.0_x64.dmg"
        );
        let dmg_fallback = vec![make_asset("SmartSchedule_1.2.0.dmg")];
        assert_eq!(
            select_release_asset(&dmg_fallback, "macos", "aarch64")
                .unwrap()
                .name,
            "SmartSchedule_1.2.0.dmg"
        );

        // Linux prefers AppImage > deb > rpm, ignores .sig
        assert_eq!(
            select_release_asset(&full_assets, "linux", "x86_64")
                .unwrap()
                .name,
            "SmartSchedule_1.2.0_amd64.AppImage"
        );
        let deb_and_rpm = vec![
            make_asset("SmartSchedule-1.2.0-1.x86_64.rpm"),
            make_asset("SmartSchedule_1.2.0_amd64.deb"),
        ];
        assert_eq!(
            select_release_asset(&deb_and_rpm, "linux", "x86_64")
                .unwrap()
                .name,
            "SmartSchedule_1.2.0_amd64.deb"
        );
        let rpm_only = vec![make_asset("SmartSchedule-1.2.0-1.x86_64.rpm")];
        assert_eq!(
            select_release_asset(&rpm_only, "linux", "x86_64")
                .unwrap()
                .name,
            "SmartSchedule-1.2.0-1.x86_64.rpm"
        );

        // Unknown OS returns None
        assert!(select_release_asset(&full_assets, "freebsd", "x86_64").is_none());
    }
}

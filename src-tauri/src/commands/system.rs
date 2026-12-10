use std::{path::{Path, PathBuf}, process::Command};
#[cfg(target_os = "macos")]
use std::{io::{BufRead, BufReader, Write}, process::Stdio};
use std::sync::{atomic::{AtomicU64, Ordering}, Mutex, OnceLock};

use serde_json::{json, Value};
use rusqlite::OptionalExtension;
use tauri::{AppHandle, Emitter, Manager, State, Theme, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use crate::{client_log, db, state::AppState};

#[tauri::command]
pub fn network_activity_status(state: State<'_, AppState>) -> Value {
    serde_json::to_value(state.network_activity.snapshot()).expect("network snapshot is serializable")
}

static PENDING_NOTIFICATION_MESSAGE: OnceLock<Mutex<Option<Value>>> = OnceLock::new();
static APP_THEME: OnceLock<Mutex<Option<String>>> = OnceLock::new();
static NEXT_NOTIFICATION_CLICK_ID: AtomicU64 = AtomicU64::new(1);
const GMAIL_ICON_URL: &str = "https://upload.wikimedia.org/wikipedia/commons/2/2e/Gmail_2020.png";

fn pending_notification_message() -> &'static Mutex<Option<Value>> {
    PENDING_NOTIFICATION_MESSAGE.get_or_init(|| Mutex::new(None))
}

pub fn message_id_from_args(args: &[String]) -> Option<i64> {
    let index = args.iter().position(|arg| arg == "--open-message")?;
    args.get(index + 1)?.parse::<i64>().ok().filter(|id| *id > 0)
}

#[cfg(test)]
mod notification_tests {
    use super::{message_id_from_args, new_mail_notification_content, queue_notification_message, system_take_notification_message};
    use serde_json::json;

    #[test]
    fn notification_click_requires_a_positive_message_id() {
        assert_eq!(message_id_from_args(&["onemail".into(), "--open-message".into(), "42".into()]), Some(42));
        assert_eq!(message_id_from_args(&["onemail".into(), "--open-message".into(), "0".into()]), None);
        assert_eq!(message_id_from_args(&["onemail".into(), "--open-message".into()]), None);
    }

    #[test]
    fn pending_click_is_consumed_once_and_has_a_unique_id() {
        let first = queue_notification_message(42);
        let second = queue_notification_message(42);
        assert_ne!(first["clickId"], second["clickId"]);
        assert_eq!(system_take_notification_message(), Some(second));
        assert_eq!(system_take_notification_message(), None);
    }

    #[test]
    fn native_new_mail_content_targets_the_newest_message() {
        let notification = json!({
            "messageCount": 2,
            "messages": [
                { "messageId": 10, "fromName": "Alice", "subject": "First", "receivedAt": "2026-09-23T00:00:00Z" },
                { "messageId": 11, "fromEmail": "bob@example.com", "subject": "Second", "receivedAt": "2026-09-23T00:01:00Z" }
            ]
        });
        let (title, body, message_id) = new_mail_notification_content(&notification, true).unwrap();
        assert_eq!(title, "2 new emails");
        assert!(body.contains("Alice：First"));
        assert_eq!(message_id, Some(11));
    }
}

pub fn queue_notification_message(message_id: i64) -> Value {
    let click = json!({
        "clickId": NEXT_NOTIFICATION_CLICK_ID.fetch_add(1, Ordering::Relaxed),
        "messageId": message_id
    });
    if let Ok(mut pending) = pending_notification_message().lock() {
        *pending = Some(click.clone());
    }
    click
}

pub fn open_notification_message(app: &AppHandle, message_id: i64) {
    let click = queue_notification_message(message_id);
    crate::background::show_main_window(app);
    let _ = app.emit("notifications/openMessage", click);
}

#[tauri::command]
pub fn system_take_notification_message() -> Option<Value> {
    pending_notification_message().lock().ok()?.take()
}

async fn provider_icon(app: &AppHandle, provider_key: Option<&str>) -> Option<std::path::PathBuf> {
    let provider_key = provider_key?;
    let directory = app.path().app_cache_dir().ok()?.join("notification-providers");
    std::fs::create_dir_all(&directory).ok()?;
    if provider_key == "gmail" {
        let path = directory.join("gmail-online.png");
        if path.metadata().is_ok_and(|metadata| metadata.len() > 8) {
            return Some(path);
        }
        let activity_state = app.try_state::<AppState>();
        let _network_request = activity_state.as_ref().map(|state| state.network_activity.begin("icon"));
        let response = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(5))
            .build().ok()?
            .get(GMAIL_ICON_URL).send().await.ok()?;
        if !response.status().is_success() { return None; }
        let bytes = response.bytes().await.ok()?;
        if bytes.len() < 8 || bytes.len() > 64 * 1024 || !bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
            return None;
        }
        std::fs::write(&path, bytes).ok()?;
        return Some(path);
    }
    let (name, bytes): (&str, &[u8]) = match provider_key {
        "qq" => ("qq.png", include_bytes!("../../icons/notification-providers/qq.png")),
        "aliyun" | "aliyunEnterprise" => ("aliyun.png", include_bytes!("../../icons/notification-providers/aliyun.png")),
        "icloud" => ("icloud.png", include_bytes!("../../icons/notification-providers/icloud.png")),
        "mailru" => ("mailru.png", include_bytes!("../../icons/notification-providers/mailru.png")),
        "sina" => ("sina.png", include_bytes!("../../icons/notification-providers/sina.png")),
        "outlook" => ("outlook.png", include_bytes!("../../icons/notification-providers/outlook.png")),
        "163" => ("netease.png", include_bytes!("../../icons/notification-providers/netease.png")),
        _ => return None,
    };
    let path = directory.join(name);
    std::fs::write(&path, bytes).ok()?;
    Some(path)
}

#[tauri::command]
pub fn system_info(state: State<'_, AppState>) -> Value {
    json!({
        "platform": javascript_platform(),
        "appVersion": state.app_version,
        "databasePath": state.database_path.to_string_lossy(),
        "userDataPath": state.user_data_path.to_string_lossy()
    })
}

#[tauri::command]
pub fn system_process_memory() -> Result<u64, String> {
    let pid = sysinfo::get_current_pid().map_err(|error| error.to_string())?;
    let mut system = sysinfo::System::new();
    system.refresh_processes_specifics(
        sysinfo::ProcessesToUpdate::Some(&[pid]),
        true,
        sysinfo::ProcessRefreshKind::nothing().with_memory(),
    );
    system.process(pid)
        .map(|process| process.memory())
        .ok_or_else(|| "无法读取应用内存占用。".to_string())
}

#[tauri::command]
pub fn system_database_size(state: State<'_, AppState>) -> Result<u64, String> {
    let database = &state.database_path;
    let main_size = std::fs::metadata(database)
        .map_err(|error| format!("读取数据库大小失败：{error}"))?
        .len();
    let mut wal_name = database.as_os_str().to_os_string();
    wal_name.push("-wal");
    let wal_size = match std::fs::metadata(wal_name) {
        Ok(metadata) => metadata.len(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => 0,
        Err(error) => return Err(format!("读取数据库 WAL 大小失败：{error}")),
    };
    Ok(main_size + wal_size)
}

#[tauri::command]
pub fn system_set_title_bar_theme(window: WebviewWindow, theme: String) -> Result<bool, String> {
    let next_theme = match theme.as_str() {
        "light" => Theme::Light,
        "dark" => Theme::Dark,
        _ => return Ok(false),
    };
    let app = window.app_handle();
    for current in app.webview_windows().values() {
        current.set_theme(Some(next_theme))
            .map_err(|error| format!("更新窗口主题失败：{error}"))?;
    }
    *APP_THEME.get_or_init(|| Mutex::new(None)).lock()
        .map_err(|_| "读取窗口主题失败。".to_string())? = Some(theme.clone());
    let _ = app.emit("appearance/themeChanged", theme);
    Ok(true)
}

#[tauri::command]
pub fn system_get_theme() -> Result<Option<String>, String> {
    Ok(APP_THEME.get_or_init(|| Mutex::new(None)).lock()
        .map_err(|_| "读取窗口主题失败。".to_string())?.clone())
}

#[tauri::command]
pub fn system_reveal_logs(app: AppHandle) -> Result<bool, String> {
    client_log::reveal(&app)
}

#[tauri::command]
pub fn system_open_database_directory(state: State<'_, AppState>) -> Result<bool, String> {
    let directory = state.database_path.parent().ok_or("数据库目录无效。")?;
    open::that(directory).map_err(|error| format!("打开数据库目录失败：{error}"))?;
    Ok(true)
}

#[tauri::command]
pub fn system_reload_client(app: AppHandle) -> Result<bool, String> {
    let window = app.get_webview_window("main").ok_or("主窗口不可用。")?;
    client_log::write(&app, "INFO Client reloaded")?;
    window.reload().map_err(|error| error.to_string())?;
    Ok(true)
}

#[tauri::command]
pub fn system_open_devtools(app: AppHandle) -> Result<bool, String> {
    let window = app.get_webview_window("main").ok_or("主窗口不可用。")?;
    client_log::write(&app, "INFO Developer tools opened")?;
    window.open_devtools();
    window.set_focus().map_err(|error| error.to_string())?;
    Ok(true)
}

#[tauri::command]
pub fn system_reveal_path(path: String) -> Result<bool, String> {
    let target = path.trim();
    if target.is_empty() {
        return Ok(false);
    }
    reveal_path(Path::new(target))?;
    Ok(true)
}

/// 用系统默认程序打开一个本地文件（附件预览用）。

/// 有新邮件时让任务栏/Dock 图标提醒（Windows 闪烁、macOS 跳动、Linux 设置紧急提示）。
pub fn request_attention(app: &AppHandle) {
    use tauri::{Manager, UserAttentionType};
    if let Some(window) = app.get_webview_window("main") {
        if window.is_focused().unwrap_or(false) {
            return;
        }
        let _ = window.request_user_attention(Some(UserAttentionType::Critical));
    }
}

/// 用户回到窗口后取消提醒。
pub fn clear_attention(app: &AppHandle) {
    use tauri::Manager;
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.request_user_attention(None::<tauri::UserAttentionType>);
    }
}

#[tauri::command]
pub fn system_open_path(path: String) -> Result<bool, String> {
    let target = PathBuf::from(&path);
    if !target.exists() {
        return Err("文件不存在，请重新下载附件。".to_string());
    }
    open_path(&target)?;
    Ok(true)
}

#[tauri::command]
pub fn system_open_external(url: String) -> Result<bool, String> {
    let target = url.trim();
    if !target.starts_with("https://") && !target.starts_with("http://") {
        return Ok(false);
    }
    open::that(target).map_err(|error| format!("打开链接失败：{error}"))?;
    Ok(true)
}

pub async fn system_send_notification(
    app: AppHandle,
    title: String,
    body: String,
    sound: Option<String>,
    message_id: Option<i64>,
    provider_key: Option<String>,
) -> Result<(), String> {
    let icon = provider_icon(&app, provider_key.as_deref()).await;
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "macos")]
        {
            let _ = app;
            return send_mac_notification(&title, &body, sound.as_deref(), icon.as_deref(), message_id);
        }

        #[cfg(not(target_os = "macos"))]
        {
            #[cfg(target_os = "windows")]
            let app_id = app.config().identifier.clone();
            let mut notification = notify_rust::Notification::new();
            notification.summary(&title).body(&body);
            // 有邮件 id 时必须声明 default 动作，否则 freedesktop 通知中心点正文
            // 不会回传 ActionInvoked，wait_for_response 永远收不到回调（点击无反应）。
            if message_id.is_some_and(|id| id > 0) {
                notification.action("default", "打开");
            }
            #[cfg(target_os = "windows")]
            if !tauri::is_dev() {
                notification.app_id(&app_id);
            }
            #[cfg(target_os = "linux")]
            notification.appname("OneMail 往来");
            if let Some(sound) = sound.as_deref() {
                notification.sound_name(sound);
            }
            if let Some(icon) = icon.as_deref().and_then(Path::to_str) {
                notification.image_path(icon);
            }
            let handle = notification.show().map_err(|error| error.to_string())?;
            if let Some(message_id) = message_id.filter(|id| *id > 0) {
                std::thread::spawn(move || {
                    let _ = handle.wait_for_response(|response: &notify_rust::NotificationResponse| {
                        if response.is_default_action() {
                            open_notification_message(&app, message_id);
                            if let Some(window) = app.get_webview_window("main") {
                                let _ = window.unminimize();
                                let _ = window.show();
                                let _ = window.set_focus();
                            }
                        }
                    });
                });
            }
            Ok(())
        }
    })
    .await
    .map_err(|error| error.to_string())?
}

pub(crate) async fn send_new_mail_notification(app: &AppHandle, notification: &Value) -> Result<(), String> {
    let account_id = notification["accountId"].as_i64().ok_or("新邮件通知缺少账号")?;
    let connection = db::open(app.state::<AppState>().inner())?;
    let locale = connection.query_row(
        "SELECT setting_value FROM onemail_app_settings WHERE setting_key='locale'",
        [], |row| row.get::<_, String>(0),
    ).optional().map_err(|error| error.to_string())?.unwrap_or_else(|| "zh-CN".to_owned());
    let provider_key = connection.query_row(
        "SELECT provider_key FROM onemail_mail_accounts WHERE account_id=?1",
        [account_id], |row| row.get::<_, String>(0),
    ).optional().map_err(|error| error.to_string())?;
    let english = locale.to_ascii_lowercase().starts_with("en");
    let (title, body, message_id) = new_mail_notification_content(notification, english)?;
    let sound = if cfg!(target_os = "macos") { "Ping" } else if cfg!(target_os = "windows") { "Mail" } else { "message-new-instant" };
    system_send_notification(
        app.clone(), title, body, Some(sound.to_owned()), message_id, provider_key,
    ).await
}

fn new_mail_notification_content(notification: &Value, english: bool) -> Result<(String, String, Option<i64>), String> {
    let messages = notification["messages"].as_array().ok_or("新邮件通知缺少邮件")?;
    let first = messages.iter().max_by_key(|message| message["receivedAt"].as_str()).ok_or("新邮件通知为空")?;
    let sender = first["fromName"].as_str().filter(|value| !value.trim().is_empty())
        .or_else(|| first["fromEmail"].as_str().filter(|value| !value.trim().is_empty()))
        .unwrap_or(if english { "Unknown sender" } else { "未知发件人" });
    let subject = first["subject"].as_str().filter(|value| !value.trim().is_empty())
        .unwrap_or(if english { "No subject" } else { "无主题" });
    let count = notification["messageCount"].as_u64().unwrap_or(messages.len() as u64);
    let (title, body) = if count == 1 {
        (sender.to_owned(), subject.to_owned())
    } else {
        let title = if english { format!("{count} new emails") } else { format!("{count} 封新邮件") };
        let body = messages.iter().take(3).map(|message| {
            let sender = message["fromName"].as_str().filter(|value| !value.trim().is_empty())
                .or_else(|| message["fromEmail"].as_str().filter(|value| !value.trim().is_empty()))
                .unwrap_or(if english { "Unknown sender" } else { "未知发件人" });
            let subject = message["subject"].as_str().filter(|value| !value.trim().is_empty())
                .unwrap_or(if english { "No subject" } else { "无主题" });
            format!("{sender}：{subject}")
        }).collect::<Vec<_>>().join("\n");
        (title, body)
    };
    Ok((title, body, first["messageId"].as_i64()))
}

#[cfg(target_os = "macos")]
fn send_mac_notification(
    title: &str,
    body: &str,
    sound: Option<&str>,
    icon: Option<&Path>,
    message_id: Option<i64>,
) -> Result<(), String> {
    let executable = std::env::current_exe().map_err(|error| error.to_string())?;
    let helper = if tauri::is_dev() {
        executable
            .parent()
            .ok_or("无法定位开发版可执行文件")?
            .join("bundle/macos/OneMail Dev.app/Contents/MacOS/onemail")
    } else {
        executable
    };
    let mut child = Command::new(&helper)
        .arg("--notify-stdin")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("无法启动开发版通知程序 {}: {error}", helper.display()))?;
    let payload = serde_json::to_vec(&json!({
        "title": title,
        "body": body,
        "sound": sound,
        "iconPath": icon.and_then(Path::to_str),
        "messageId": message_id.filter(|id| *id > 0)
    }))
        .map_err(|error| error.to_string())?;
    child
        .stdin
        .take()
        .ok_or("无法写入通知内容")?
        .write_all(&payload)
        .map_err(|error| error.to_string())?;
    let mut ready = String::new();
    BufReader::new(child.stdout.take().ok_or("无法读取通知程序状态")?)
        .read_line(&mut ready)
        .map_err(|error| error.to_string())?;
    if ready.trim() == "ready" {
        std::thread::spawn(move || { let _ = child.wait(); });
        Ok(())
    } else {
        let output = child.wait_with_output().map_err(|error| error.to_string())?;
        Err(String::from_utf8_lossy(&output.stderr).trim().to_owned())
    }
}

#[tauri::command]
pub fn accounts_open_add_window(app: AppHandle) -> Result<bool, String> {
    if let Some(window) = app.get_webview_window("add-account") {
        window
            .show()
            .and_then(|_| window.set_focus())
            .map_err(|error| format!("打开添加账号窗口失败：{error}"))?;
        return Ok(true);
    }

    // 平台差异化：Linux/macOS 的窗口装饰是被配置文件整体关掉的（或者由
    // titleBarStyle 覆盖），这里必须明确打开，否则会出现「系统白边框 + 自绘
    // 按钮叠在一起、Body 空白」的叠加态；Windows 则始终使用系统标题栏，
    // 避免界面里再画一套自绘按钮。
    let builder = WebviewWindowBuilder::new(
        &app,
        "add-account",
        WebviewUrl::App("index.html#/accounts/new".into()),
    )
    .title("添加账户")
    .inner_size(480.0, 520.0)
    .min_inner_size(440.0, 460.0)
    .resizable(true)
    .center();
    let builder = builder.decorations(true);
    builder
        .build()
        .map_err(|error| format!("创建添加账号窗口失败：{error}"))?;
    Ok(true)
}

/// 创建（或复用）设置窗口。
///
/// 设置窗口关闭时只隐藏、不销毁：WebView 首次创建要加载整个 SPA 包
/// （dev 下还要经过 Vite 逐模块编译），每次重建都要重付这份成本，
/// 所以打开一次后保持隐藏状态，后续 show 是毫秒级。
pub(crate) fn settings_window(app: &AppHandle, visible: bool) -> Result<tauri::WebviewWindow, String> {
    if let Some(window) = app.get_webview_window("settings") {
        return Ok(window);
    }
    let started = std::time::Instant::now();
    let window = WebviewWindowBuilder::new(
        app,
        "settings",
        WebviewUrl::App("index.html#/settings?section=general".into()),
    )
    .title("设置 - OneMail")
    // 配置文件把 decorations 整体关掉了，二级窗口必须显式打开系统标题栏：
    // 否则窗口既不能拖也不能最小化，看起来就是「关不掉的小白板」（Windows 上
    // 还会叠出两套窗口按钮）。
    .decorations(true)
    .inner_size(720.0, 540.0)
    .min_inner_size(640.0, 480.0)
    .center()
    .visible(visible)
    .build()
    .map_err(|error| format!("创建设置窗口失败：{error}"))?;

    // 关闭 = 隐藏，保住已加载的 WebView
    let handle = window.clone();
    window.on_window_event(move |event| {
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            let _ = handle.hide();
        }
    });

    let _ = crate::client_log::write(
        app,
        &format!(
            "INFO Settings window created in {}ms (visible={visible})",
            started.elapsed().as_millis()
        ),
    );
    Ok(window)
}

#[tauri::command]
pub fn settings_open_window(app: AppHandle, section: Option<String>) -> Result<bool, String> {
    let section = match section.as_deref() {
        Some("about") => "about",
        _ => "general",
    };
    let window = settings_window(&app, false)?;
    window
        .show()
        .and_then(|_| window.set_focus())
        .map_err(|error| format!("打开设置窗口失败：{error}"))?;
    if app.get_webview_window("settings").is_some() {
        let _ = app.emit_to("settings", "settings/showSection", section);
    }
    Ok(true)
}

#[tauri::command]
pub fn original_message_open_window(app: AppHandle, subject: Option<String>) -> Result<bool, String> {
    let title = subject.as_deref().map(str::trim).filter(|value| !value.is_empty()).unwrap_or("无主题");
    if let Some(window) = app.get_webview_window("original-message") {
        window.set_title(title).and_then(|_| window.show()).and_then(|_| window.set_focus())
            .map_err(|error| format!("打开邮件原文窗口失败：{error}"))?;
        return Ok(true);
    }
    WebviewWindowBuilder::new(
        &app,
        "original-message",
        WebviewUrl::App("index.html#/original-message".into()),
    )
    .title(title)
    .decorations(true)
    .inner_size(960.0, 740.0)
    .min_inner_size(620.0, 480.0)
    .center()
    .build()
    .map_err(|error| format!("创建邮件原文窗口失败：{error}"))?;
    Ok(true)
}

#[tauri::command]
pub fn accounts_close_add_window(app: AppHandle) -> Result<bool, String> {
    if let Some(window) = app.get_webview_window("add-account") {
        window
            .close()
            .map_err(|error| format!("关闭添加账号窗口失败：{error}"))?;
    }
    Ok(true)
}

fn javascript_platform() -> &'static str {
    #[cfg(target_os = "macos")]
    return "darwin";
    #[cfg(target_os = "windows")]
    return "win32";
    #[cfg(target_os = "linux")]
    return "linux";
    #[allow(unreachable_code)]
    "unknown"
}

fn open_path(path: &Path) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let status = Command::new("open").arg(path).status();

    #[cfg(target_os = "windows")]
    let status = Command::new("cmd").args(["/C", "start", ""]).arg(path).status();

    #[cfg(target_os = "linux")]
    let status = Command::new("xdg-open").arg(path).status();

    status
        .map_err(|error| format!("打开文件失败：{error}"))
        .and_then(|status| {
            if status.success() {
                Ok(())
            } else {
                Err("系统未能打开该文件。".to_string())
            }
        })
}

fn reveal_path(path: &Path) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let status = Command::new("open").arg("-R").arg(path).status();

    #[cfg(target_os = "windows")]
    let status = Command::new("explorer")
        .arg(format!("/select,{}", path.display()))
        .status();

    #[cfg(target_os = "linux")]
    let status = Command::new("xdg-open")
        .arg(path.parent().unwrap_or(path))
        .status();

    status
        .map_err(|error| format!("打开文件管理器失败：{error}"))
        .and_then(|status| {
            if status.success() {
                Ok(())
            } else {
                Err("文件管理器未能打开目标路径。".to_string())
            }
        })
}

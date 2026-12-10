use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::{client_log, commands::system, mail::sync as mail_sync, state::{wait_for_batch, AppState, BatchStart}};

#[tauri::command]
pub async fn sync_start_all(
    app: AppHandle,
    state: State<'_, AppState>,
    mode: Option<String>,
) -> Result<Value, String> {
    loop {
        match state.sync_batch_tracker.start(mode.as_deref())? {
            BatchStart::Join(receiver) => return wait_for_batch(receiver).await,
            BatchStart::WaitOther(receiver) => {
                let _ = wait_for_batch(receiver).await;
                tokio::task::yield_now().await;
            }
            BatchStart::Leader(guard) => {
                let _ = client_log::write(&app, "INFO Manual sync started");
                let result = mail_sync::sync_all(&state, mode.as_deref(), |result, completed, total| {
                    let status = if result.get("ok").and_then(Value::as_bool) == Some(true) { "complete" } else { "failed" };
                    let _ = client_log::write(&app, &format!("INFO Sync account {} {status} ({completed}/{total})", result["accountId"]));
                    publish_sync_result(&app, result, mode.as_deref(), "manual");
                    let _ = app.emit("sync/progress", json!({
                        "accountId": result["accountId"], "completed": completed, "total": total,
                        "ok": result["ok"], "skipped": result.get("skipped").and_then(Value::as_bool).unwrap_or(false),
                        "error": result.get("error").and_then(Value::as_str)
                    }));
                }, Some(&|account_id, stage, folder| {
                    let _ = client_log::write(&app, &format!("INFO Sync step account {account_id} stage={stage}"));
                    let _ = app.emit("sync/progress", json!({ "accountId": account_id, "stage": stage, "folder": folder }));
                })).await;
                let _ = client_log::write(&app, "INFO Manual sync finished");
                guard.complete(result.clone());
                return result;
            }
        }
    }
}

#[tauri::command]
pub async fn sync_start_account(
    app: AppHandle,
    state: State<'_, AppState>,
    account_id: i64,
    mode: Option<String>,
) -> Result<Value, String> {
    let _ = client_log::write(&app, &format!("INFO Sync account {account_id} started"));
    let result = mail_sync::sync_account(&state, account_id, mode.as_deref(), Some(&|account_id, stage, folder| {
        let _ = client_log::write(&app, &format!("INFO Sync step account {account_id} stage={stage}"));
        let _ = app.emit("sync/progress", json!({ "accountId": account_id, "stage": stage, "folder": folder }));
    })).await.map_err(|error| {
        let _ = client_log::write(&app, &format!("WARN Sync account {account_id} failed"));
        error
    })?;
    let status = if result.get("ok").and_then(Value::as_bool) == Some(true) { "complete" } else { "failed" };
    let level = if status == "failed" { "WARN" } else { "INFO" };
    let _ = client_log::write(&app, &format!("{level} Sync account {account_id} {status}"));
    publish_sync_result(&app, &result, mode.as_deref(), "manual");
    if result.get("ok").and_then(Value::as_bool) == Some(false)
        && result.get("skipped").and_then(Value::as_bool) != Some(true)
    {
        return Err(result.get("error").and_then(Value::as_str).unwrap_or("账号同步未完成。").to_string());
    }
    Ok(result)
}

pub(crate) fn publish_sync_result(app: &AppHandle, result: &Value, mode: Option<&str>, reason: &str) {
    // 同步完成即预取正文（最近 30 天、≤5MB），让打开邮件不依赖服务器文件夹状态
    crate::mail::body::spawn_body_prefetch(app, None);
    let account_results = result
        .get("accounts")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_else(|| std::slice::from_ref(result));

    for account_result in account_results {
        if account_result.get("skipped").and_then(Value::as_bool) == Some(true)
            || (account_result.get("ok").and_then(Value::as_bool) != Some(true)
                && account_result.get("newMessageCount").and_then(Value::as_u64).unwrap_or(0) == 0)
        {
            continue;
        }
        let Some(account_id) = account_result.get("accountId").and_then(Value::as_i64) else {
            continue;
        };
        let changed_at = crate::db::now_iso();
        // 重建联系人索引是纯同步的 SQLite 批量写，放到阻塞线程池，
        // 避免在 tokio 工作线程上卡住后续同步任务与 IPC。
        // 关键：mailboxChanged 必须等 reindex 落完之后再发，否则前端收到事件立刻
        // 重新查询，读到的还是旧索引 —— 表现为「未读角标要手动切分组才刷新」。
        let handle = {
            let handle = app.clone();
            tauri::async_runtime::spawn_blocking(move || {
                if let Some(state) = handle.try_state::<AppState>() {
                    super::correspondents::reindex_account(&state, account_id);
                }
            })
        };
        let notification = new_mail_notification(account_result, mode);
        let emitter = app.clone();
        let reason_owned = reason.to_owned();
        let payload = json!({
            "accountId": account_id,
            "reason": reason,
            "changedAt": changed_at
        });
        tauri::async_runtime::spawn(async move {
            let _ = handle.await;
            let _ = emitter.emit("sync/mailboxChanged", payload);

            let Some(mut notification) = notification else { return };
            // 新邮件（newMessages 只收 INBOX，天然排除垃圾）→ 任务栏图标提醒
            system::request_attention(&emitter);
            notification["reason"] = Value::String(reason_owned);
            let _ = emitter.emit("notifications/newMail", &notification);
            if let Err(error) = system::send_new_mail_notification(&emitter, &notification).await {
                eprintln!("Failed to show new-mail notification: {error}");
            }
        });
    }
}

fn new_mail_notification(account_result: &Value, mode: Option<&str>) -> Option<Value> {
    if mode == Some("initial") {
        return None;
    }
    let account_id = account_result.get("accountId").and_then(Value::as_i64)?;
    let message_count = account_result
        .get("newMessageCount")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let messages = account_result
        .get("newMessages")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if message_count == 0 || messages.is_empty() {
        return None;
    }

    Some(json!({
        "notificationId": format!(
            "{account_id}-{}",
            chrono::Utc::now().timestamp_millis()
        ),
        "accountId": account_id,
        "accountEmail": account_result.get("accountEmail").cloned(),
        "reason": "manual",
        "messageCount": message_count,
        "messages": messages,
        "notifiedAt": crate::db::now_iso()
    }))
}

#[cfg(test)]
mod tests {
    use super::new_mail_notification;
    use serde_json::json;

    #[test]
    fn initial_sync_never_creates_a_new_mail_notification() {
        let result = json!({
            "accountId": 1,
            "newMessageCount": 1,
            "newMessages": [{ "messageId": 10, "accountId": 1 }]
        });

        assert_eq!(new_mail_notification(&result, Some("initial")), None);
    }

    #[test]
    fn refresh_only_notifies_when_new_messages_were_inserted() {
        let empty = json!({ "accountId": 1, "newMessageCount": 0, "newMessages": [] });
        assert_eq!(new_mail_notification(&empty, Some("refresh")), None);

        let result = json!({
            "accountId": 1,
            "accountEmail": "owner@example.com",
            "newMessageCount": 1,
            "newMessages": [{ "messageId": 10, "accountId": 1, "subject": "New" }]
        });
        let notification =
            new_mail_notification(&result, Some("refresh")).expect("new mail notification");

        assert_eq!(notification["messageCount"], 1);
        assert_eq!(notification["messages"][0]["messageId"], 10);
    }
}

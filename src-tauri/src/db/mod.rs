use rusqlite::{Connection, OpenFlags};

use crate::state::AppState;

pub mod correspondents;

pub(crate) const SCHEMA_SQL: &str = include_str!("schema.sql");

/// 数据库结构版本，写入 `PRAGMA user_version`。
/// 1：往来联系人索引（三张表 + 首次全量回填）。
/// 2：`mail_messages.junk_override`（单封邮件的垃圾归属覆盖）需要重算索引。
const SCHEMA_VERSION: i64 = 8;

pub fn initialize(state: &AppState) -> Result<(), String> {
    let connection = open(state)?;
    connection
        .execute_batch(SCHEMA_SQL)
        .map_err(|error| format!("初始化数据库失败：{error}"))?;
    ensure_compatibility(&connection)?;
    apply_migrations(&connection)?;
    clear_imap_read_overrides(&connection, None)?;
    recover_interrupted_syncs(&connection)
}

pub(crate) fn clear_imap_read_overrides(connection: &Connection, account_id: Option<i64>) -> Result<(), String> {
    connection.execute(
        "UPDATE onemail_mail_messages AS m SET read_state_override=NULL
         WHERE read_state_override IS NOT NULL AND (?1 IS NULL OR m.account_id=?1)
           AND m.folder_id IN (
             SELECT f.folder_id FROM onemail_mail_folders f
             LEFT JOIN onemail_folder_sync_states s ON s.folder_id=f.folder_id
             WHERE COALESCE(s.highest_modseq,'') NOT LIKE 'gmail-history:%'
               AND COALESCE(s.highest_modseq,'') NOT LIKE 'graph-delta:%')",
        [account_id],
    ).map_err(|error| format!("清理已完成的 IMAP 已读状态保护失败：{error}"))?;
    Ok(())
}

/// 顺序迁移：版本落后时重建联系人索引并推进 `user_version`。
fn apply_migrations(connection: &Connection) -> Result<(), String> {
    let version = correspondents::schema_version(connection)?;
    if version >= SCHEMA_VERSION {
        return Ok(());
    }
    if version < 2 {
        correspondents::rebuild_all(connection)?;
    }
    // v3：联系人排序改用「邮件到达时间」（received_at），老库里的 last_at 是
    // 按发件时间算的，必须整体重建一次才能生效
    if version < 3 {
        correspondents::rebuild_all(connection)?;
    }
    // v4：时间列历史上存的是 RFC 2822 原文（"Wed, 28 Oct 2026 ... (CST)"），
    // 字符串排序等于按星期名字母序，必须归一化成 ISO-8601 再重建索引
    if version < 4 {
        normalize_timestamp_columns(connection)?;
        correspondents::rebuild_all(connection)?;
    }
    // v5：索引里残留了服务器上已删除的邮件（远端 remote_deleted=1），
    // 点开时后端查不到行会报「邮件不存在」；清掉这些链接并重建
    // v6：往来人口径修正——收件邮件只看发件人（之前把共同收件人也算了进来），
    // 自己发出的邮件看收件人/抄送。必须整体重建，否则旧联系人不消失。
    // v7：MCP 草稿的幂等键。AI 客户端重试 create_draft 时用同一个 clientKey，
    // 不会产生重复草稿；该列只在 MCP 创建的草稿上有值。
    if version < 7 {
        add_column_if_missing(connection, "onemail_outbox_messages", "mcp_key", "TEXT")?;
        connection
            .execute(
                "CREATE UNIQUE INDEX IF NOT EXISTS idx_outbox_mcp_key
                 ON onemail_outbox_messages(mcp_key) WHERE mcp_key IS NOT NULL",
                [],
            )
            .map_err(|error| format!("创建 MCP 幂等索引失败：{error}"))?;
    }
    if version < 6 {
        correspondents::rebuild_all(connection)?;
    }
    if version < 5 {
        connection
            .execute(
                "DELETE FROM onemail_correspondent_messages
                 WHERE source='mail' AND message_id IN (
                   SELECT message_id FROM onemail_mail_messages WHERE remote_deleted=1
                 )",
                [],
            )
            .map_err(|error| format!("清理已删除邮件的索引失败：{error}"))?;
        correspondents::rebuild_all(connection)?;
    }
    correspondents::set_schema_version(connection, SCHEMA_VERSION)
}


/// 把 mail_messages 里的时间列批量归一化为 ISO-8601（v4 迁移）。
fn normalize_timestamp_columns(connection: &Connection) -> Result<(), String> {
    let rows = {
        let mut statement = connection
            .prepare(
                "SELECT message_id, received_at, internal_date, sent_at
                 FROM onemail_mail_messages",
            )
            .map_err(|error| format!("读取邮件时间失败：{error}"))?;
        let collected = statement
            .query_map([], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                ))
            })
            .map_err(|error| format!("读取邮件时间失败：{error}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| format!("读取邮件时间失败：{error}"))?;
        collected
    };

    for (message_id, received_at, internal_date, sent_at) in rows {
        let next_received = crate::mail::sync::normalize_timestamp(received_at.as_deref());
        let next_internal = crate::mail::sync::normalize_timestamp(internal_date.as_deref());
        let next_sent = crate::mail::sync::normalize_timestamp(sent_at.as_deref());
        if next_received == received_at && next_internal == internal_date && next_sent == sent_at {
            continue;
        }
        connection
            .execute(
                "UPDATE onemail_mail_messages
                 SET received_at=COALESCE(?2,received_at),
                     internal_date=COALESCE(?3,internal_date),
                     sent_at=COALESCE(?4,sent_at)
                 WHERE message_id=?1",
                rusqlite::params![message_id, next_received, next_internal, next_sent],
            )
            .map_err(|error| format!("归一化邮件时间失败：{error}"))?;
    }
    Ok(())
}

fn recover_interrupted_syncs(connection: &Connection) -> Result<(), String> {
    connection
        .execute(
            "UPDATE onemail_mail_accounts
             SET status='sync_error',last_error='上次同步意外中断，请重新刷新。',
                 updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
             WHERE status='syncing'",
            [],
        )
        .map(|_| ())
        .map_err(|error| format!("恢复中断的同步状态失败：{error}"))
}

fn ensure_compatibility(connection: &Connection) -> Result<(), String> {
    add_column_if_missing(connection, "onemail_provider_presets", "smtp_host", "TEXT")?;
    add_column_if_missing(
        connection,
        "onemail_provider_presets",
        "smtp_port",
        "INTEGER",
    )?;
    add_column_if_missing(
        connection,
        "onemail_provider_presets",
        "smtp_security",
        "TEXT",
    )?;
    add_column_if_missing(
        connection,
        "onemail_provider_presets",
        "smtp_auth_type",
        "TEXT",
    )?;
    add_column_if_missing(
        connection,
        "onemail_provider_presets",
        "smtp_requires_auth",
        "INTEGER NOT NULL DEFAULT 1",
    )?;

    add_column_if_missing(connection, "onemail_mail_accounts", "smtp_host", "TEXT")?;
    add_column_if_missing(connection, "onemail_mail_accounts", "smtp_port", "INTEGER")?;
    add_column_if_missing(connection, "onemail_mail_accounts", "smtp_security", "TEXT")?;
    add_column_if_missing(
        connection,
        "onemail_mail_accounts",
        "smtp_auth_type",
        "TEXT",
    )?;
    add_column_if_missing(
        connection,
        "onemail_mail_accounts",
        "smtp_enabled",
        "INTEGER NOT NULL DEFAULT 1",
    )?;
    add_column_if_missing(
        connection,
        "onemail_mail_accounts",
        "encrypted_password",
        "TEXT",
    )?;
    add_column_if_missing(
        connection,
        "onemail_mail_accounts",
        "connection_state",
        "TEXT NOT NULL DEFAULT 'connected'",
    )?;
    add_column_if_missing(
        connection,
        "onemail_mail_messages",
        "junk_override",
        "INTEGER CHECK (junk_override IN (0, 1))",
    )?;
    add_column_if_missing(connection, "onemail_mail_accounts", "badge_label", "TEXT")?;
    // 联系人备注名（右键设置）
    add_column_if_missing(connection, "onemail_correspondents", "alias", "TEXT")?;
    // v8：联系人信任（信任的联系人不阻止远程内容）
    add_column_if_missing(
        connection,
        "onemail_correspondents",
        "trusted",
        "INTEGER NOT NULL DEFAULT 0",
    )?;
    add_column_if_missing(connection, "onemail_mail_accounts", "badge_color", "TEXT")?;

    add_column_if_missing(
        connection,
        "onemail_mail_messages",
        "user_deleted",
        "INTEGER NOT NULL DEFAULT 0",
    )?;
    add_column_if_missing(
        connection,
        "onemail_mail_messages",
        "user_hidden",
        "INTEGER NOT NULL DEFAULT 0",
    )?;
    add_column_if_missing(connection, "onemail_mail_messages", "deleted_at", "TEXT")?;
    add_column_if_missing(connection, "onemail_mail_messages", "delete_error", "TEXT")?;
    add_column_if_missing(
        connection,
        "onemail_mail_messages",
        "last_operation_at",
        "TEXT",
    )?;
    add_column_if_missing(
        connection,
        "onemail_mail_messages",
        "read_state_override",
        "INTEGER CHECK (read_state_override IN (0, 1))",
    )?;

    add_column_if_missing(connection, "onemail_outbox_messages", "raw_mime", "TEXT")?;
    add_column_if_missing(
        connection,
        "onemail_outbox_messages",
        "remote_sent_folder_id",
        "INTEGER",
    )?;
    add_column_if_missing(
        connection,
        "onemail_outbox_messages",
        "remote_sent_uid",
        "INTEGER",
    )?;
    add_column_if_missing(connection, "onemail_outbox_messages", "deleted_at", "TEXT")?;
    add_column_if_missing(
        connection,
        "onemail_outbox_messages",
        "last_warning",
        "TEXT",
    )?;

    connection
        .execute(
            "UPDATE onemail_mail_accounts
             SET connection_state='reauthorize'
             WHERE status='auth_error' AND connection_state='connected'",
            [],
        )
        .map_err(|error| format!("迁移账号认证状态失败：{error}"))?;

    Ok(())
}

fn add_column_if_missing(
    connection: &Connection,
    table_name: &str,
    column_name: &str,
    definition: &str,
) -> Result<(), String> {
    if !table_exists(connection, table_name)? || column_exists(connection, table_name, column_name)?
    {
        return Ok(());
    }

    let sql = format!("ALTER TABLE {table_name} ADD COLUMN {column_name} {definition}");
    connection
        .execute(&sql, [])
        .map(|_| ())
        .map_err(|error| format!("升级数据库字段 {table_name}.{column_name} 失败：{error}"))
}

fn table_exists(connection: &Connection, table_name: &str) -> Result<bool, String> {
    connection
        .query_row(
            "SELECT EXISTS (
               SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?1
             )",
            [table_name],
            |row| row.get::<_, bool>(0),
        )
        .map_err(|error| format!("读取数据库表结构失败：{error}"))
}

fn column_exists(
    connection: &Connection,
    table_name: &str,
    column_name: &str,
) -> Result<bool, String> {
    let mut statement = connection
        .prepare(&format!("PRAGMA table_info({table_name})"))
        .map_err(|error| format!("读取数据库字段结构失败：{error}"))?;
    let columns = statement
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(|error| format!("读取数据库字段结构失败：{error}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| format!("读取数据库字段结构失败：{error}"))?;
    Ok(columns.iter().any(|name| name == column_name))
}

pub fn open(state: &AppState) -> Result<Connection, String> {
    open_path(&state.database_path)
}

pub(crate) fn open_path(path: &std::path::Path) -> Result<Connection, String> {
    let connection = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|error| format!("打开数据库失败：{error}"))?;

    connection
        .busy_timeout(std::time::Duration::from_secs(5))
        .map_err(|error| format!("配置数据库超时失败：{error}"))?;
    connection
        .execute_batch("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;")
        .map_err(|error| format!("配置数据库失败：{error}"))?;
    Ok(connection)
}

pub fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

#[cfg(test)]
mod tests {
    use super::{ensure_compatibility, recover_interrupted_syncs, SCHEMA_SQL};
    use rusqlite::Connection;

    #[test]
    fn schema_initializes_in_bundled_sqlite() {
        let connection = Connection::open_in_memory().expect("open in-memory database");
        connection
            .execute_batch(SCHEMA_SQL)
            .expect("initialize OneMail schema");

        let account_table: String = connection
            .query_row(
                "SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'onemail_mail_accounts'",
                [],
                |row| row.get(0),
            )
            .expect("accounts table exists");
        assert_eq!(account_table, "onemail_mail_accounts");
    }

    #[test]
    fn interrupted_sync_is_recovered_at_startup() {
        let connection = Connection::open_in_memory().expect("open in-memory database");
        connection.execute_batch(SCHEMA_SQL).expect("initialize schema");
        connection.execute(
            "INSERT INTO onemail_provider_presets (provider_key,display_name,auth_type)
             VALUES ('custom','Custom','manual')",
            [],
        ).expect("insert provider");
        connection.execute(
            "INSERT INTO onemail_mail_accounts
             (account_id,provider_key,email,normalized_email,account_label,auth_type,imap_host,imap_port,imap_security,status)
             VALUES (1,'custom','a@example.test','a@example.test','A','manual','localhost',993,'ssl_tls','syncing')",
            [],
        ).expect("insert interrupted account");
        recover_interrupted_syncs(&connection).expect("recover sync status");
        let (status, error): (String, String) = connection.query_row(
            "SELECT status,last_error FROM onemail_mail_accounts WHERE account_id=1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        ).expect("load recovered account");
        assert_eq!(status, "sync_error");
        assert!(error.contains("意外中断"));
    }

    #[test]
    fn compatibility_adds_columns_used_by_current_refresh_paths() {
        let connection = Connection::open_in_memory().expect("open in-memory database");
        connection
            .execute_batch(
                "
                CREATE TABLE onemail_provider_presets (
                  provider_key TEXT PRIMARY KEY,
                  display_name TEXT NOT NULL,
                  domains_json TEXT NOT NULL DEFAULT '[]',
                  auth_type TEXT NOT NULL,
                  imap_host TEXT,
                  imap_port INTEGER,
                  imap_security TEXT,
                  oauth_provider TEXT,
                  oauth_scopes_json TEXT NOT NULL DEFAULT '[]',
                  requires_enable_imap INTEGER NOT NULL DEFAULT 1,
                  requires_app_password INTEGER NOT NULL DEFAULT 0,
                  requires_bridge INTEGER NOT NULL DEFAULT 0,
                  setup_help_url TEXT,
                  notes TEXT,
                  is_builtin INTEGER NOT NULL DEFAULT 1,
                  is_active INTEGER NOT NULL DEFAULT 1,
                  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
                  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
                );
                CREATE TABLE onemail_mail_accounts (
                  account_id INTEGER PRIMARY KEY AUTOINCREMENT,
                  provider_key TEXT NOT NULL,
                  email TEXT NOT NULL,
                  normalized_email TEXT NOT NULL,
                  display_name TEXT,
                  account_label TEXT,
                  avatar_text TEXT,
                  color_key TEXT,
                  auth_type TEXT NOT NULL,
                  imap_host TEXT NOT NULL,
                  imap_port INTEGER NOT NULL,
                  imap_security TEXT NOT NULL,
                  sync_enabled INTEGER NOT NULL DEFAULT 1,
                  sync_interval_minutes INTEGER NOT NULL DEFAULT 15,
                  sync_window_days INTEGER NOT NULL DEFAULT 90,
                  credential_state TEXT NOT NULL DEFAULT 'pending',
                  status TEXT NOT NULL DEFAULT 'active',
                  sort_order INTEGER NOT NULL DEFAULT 0,
                  last_sync_at TEXT,
                  last_error TEXT,
                  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
                  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
                  UNIQUE(provider_key, normalized_email)
                );
                CREATE TABLE onemail_mail_messages (
                  message_id INTEGER PRIMARY KEY AUTOINCREMENT,
                  account_id INTEGER NOT NULL,
                  folder_id INTEGER NOT NULL,
                  uid INTEGER NOT NULL,
                  remote_deleted INTEGER NOT NULL DEFAULT 0,
                  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
                  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
                );
                CREATE TABLE onemail_outbox_messages (
                  outbox_id INTEGER PRIMARY KEY AUTOINCREMENT,
                  account_id INTEGER NOT NULL,
                  compose_kind TEXT NOT NULL,
                  status TEXT NOT NULL DEFAULT 'draft',
                  rfc822_message_id TEXT NOT NULL,
                  from_email TEXT NOT NULL,
                  to_json TEXT NOT NULL DEFAULT '[]',
                  cc_json TEXT NOT NULL DEFAULT '[]',
                  bcc_json TEXT NOT NULL DEFAULT '[]',
                  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
                  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
                );
                ",
            )
            .expect("create old schema");

        connection
            .execute_batch(SCHEMA_SQL)
            .expect("run current schema against old database");
        ensure_compatibility(&connection).expect("upgrade old schema");

        connection
            .prepare(
                "SELECT smtp_host,smtp_port,smtp_security,smtp_auth_type,smtp_enabled,
                        encrypted_password,connection_state
                 FROM onemail_mail_accounts",
            )
            .expect("account refresh query columns exist");
        connection
            .prepare(
                "SELECT COUNT(*) FROM onemail_mail_messages
                 WHERE remote_deleted=0 AND user_hidden=0",
            )
            .expect("message refresh filter columns exist");
        connection
            .prepare(
                "SELECT raw_mime,remote_sent_folder_id,remote_sent_uid,deleted_at,last_warning
                 FROM onemail_outbox_messages",
            )
            .expect("outbox columns exist");
        connection
            .prepare(
                "SELECT smtp_host,smtp_port,smtp_security,smtp_auth_type,smtp_requires_auth
                 FROM onemail_provider_presets",
            )
            .expect("provider smtp columns exist");
    }
}

import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'

import type {
  AccountCreatedEvent,
  AppUpdateStatus,
  BackupImportProgress,
  MailSendResult,
  MailboxChangedEvent,
  SyncProgressEvent,
  NewMailNotification,
  OneMailApi
} from '@renderer/shared/types'

function command<T>(name: string, args?: Record<string, unknown>): Promise<T> {
  return invoke<T>(name, args)
}

function subscribe<T>(eventName: string, callback: (payload: T) => void): () => void {
  let cancelled = false
  let unlisten: UnlistenFn | undefined

  void listen<T>(eventName, (event) => callback(event.payload))
    .then((nextUnlisten) => {
      if (cancelled) {
        nextUnlisten()
        return
      }
      unlisten = nextUnlisten
    })
    .catch((error) => console.warn(`Failed to subscribe to ${eventName}.`, error))

  return () => {
    cancelled = true
    unlisten?.()
  }
}

export function createDesktopApi(): OneMailApi {
  return {
    correspondents: {
      list: (query) => command('correspondents_list', { query }),
      thread: (correspondentId, before, limit) =>
        command('correspondents_thread', { correspondentId, before: before ?? null, limit: limit ?? null }),
      markRead: (correspondentId) => command('correspondents_mark_read', { correspondentId }),
      groupCounts: () => command('correspondents_group_counts'),
      setAlias: (correspondentId, alias) => command('correspondents_set_alias', { correspondentId, alias }),
      setTrusted: (correspondentId, trusted) =>
        command('correspondents_set_trusted', { correspondentId, trusted }),
      forMessage: (messageId) => command('correspondents_for_message', { messageId })
    },
    conversations: {
      list: (query) => command('conversations_list', { query }),
      messages: (query) => command('conversations_messages', { query }),
      findMessage: (messageId) => command('conversations_find_message', { messageId }),
      search: (keyword, limit, offset) => command('conversations_search', { keyword, limit, offset })
    },
    accounts: {
      list: () => command('accounts_list'),
      create: (input) => command('accounts_create', { input }),
      discoverFolders: (input) => command('accounts_discover_folders', { input }),
      onCreated: (callback) =>
        subscribe<AccountCreatedEvent>('accounts/created', callback),
      openAddWindow: () => command('accounts_open_add_window'),
      closeAddWindow: () => command('accounts_close_add_window'),
      update: (input) => command('accounts_update', { input }),
      reauthorize: (accountId) => command('accounts_reauthorize', { accountId }),
      remove: (accountId) => command('accounts_remove', { accountId })
    },
    messages: {
      stats: () => command('messages_stats'),
      get: (messageId) => command('messages_get', { messageId }),
      loadBody: (messageId) => command('messages_load_body', { messageId }),
      saveAttachment: (messageId, index) =>
        command<string>('messages_save_attachment', { messageId, index }),
      attachmentPayload: (messageId, index) =>
        command('messages_attachment_payload', { messageId, index }),
      saveAttachmentAs: (messageId, index, targetPath) =>
        command<string>('messages_save_attachment_as', { messageId, index, targetPath }),
      downloadAttachment: (messageId, index) =>
        command<string>('messages_download_attachment', { messageId, index }),
      refreshAttachments: (messageId) =>
        command('messages_refresh_attachments', { messageId }),
      setReadState: (messageId, isRead) =>
        command('messages_set_read_state', { messageId, isRead }),
      setJunkOverride: (messageId, junk) =>
        command('messages_set_junk_override', { messageId, junk }),
      setDeleted: (messageId, deleted) =>
        command('messages_set_deleted', { messageId, deleted })
    },
    compose: {
      createReplyDraft: (input) => command('compose_create_reply_draft', { input }),
      createForwardDraft: (input) => command('compose_create_forward_draft', { input }),
      send: (input) => command('compose_send', { input }),
      selectAttachments: () => command('compose_select_attachments'),
      listOutbox: (query) => command('compose_list_outbox', { query }),
      saveDraft: (input) => command('compose_save_draft', { input }),
      deleteDraft: (outboxId) => command('compose_delete_draft', { outboxId }),
      retry: (outboxId) => command('compose_retry', { outboxId }),
      deleteOutbox: (outboxId) => command('compose_delete_outbox', { outboxId }),
      onSent: (callback) => subscribe<MailSendResult>('compose/sent', callback)
    },
    sync: {
      startAll: (mode) => command('sync_start_all', { mode }),
      startAccount: (accountId, mode) =>
        command('sync_start_account', { accountId, mode }),
      onProgress: (callback) => subscribe<SyncProgressEvent>('sync/progress', callback),
      onMailboxChanged: (callback) =>
        subscribe<MailboxChangedEvent>('sync/mailboxChanged', callback)
    },
    notifications: {
      onNewMail: (callback) =>
        subscribe<NewMailNotification>('notifications/newMail', callback)
    },
    settings: {
      get: () => command('settings_get'),
      update: (input) => command('settings_update', { input }),
      getBackupSync: () => command('settings_get_backup_sync'),
      updateBackupSync: (input) => command('settings_update_backup_sync', { input }),
      testBackupSync: (input) => command('settings_test_backup_sync', { input }),
      uploadBackupSync: () => command('settings_upload_backup_sync'),
      downloadBackupSync: (operationId) =>
        command('settings_download_backup_sync', { operationId }),
      importBackupFromRemote: (input, operationId) =>
        command('settings_import_backup_from_remote', { input, operationId }),
      exportSql: () => command('settings_export_sql'),
      importSql: (operationId) => command('settings_import_sql', { operationId }),
      onBackupImportProgress: (callback) =>
        subscribe<BackupImportProgress>('settings/backupImportProgress', callback)
    },
    mcp: {
      getSettings: () => command('mcp_settings_get'),
      saveSettings: (input) => command('mcp_settings_save', { input })
    },
    translate: {
      text: (input) => command('translate_text', { text: input.text, backend: input.backend ?? null }),
      getSettings: () => command('translate_settings_get'),
      saveSettings: (input) => command('translate_settings_save', { input })
    },
    ai: {
      getSettings: () => command('ai_settings_get'),
      verifyAndSave: (input) => command('ai_settings_verify_and_save', { input }),
      clear: () => command('ai_settings_clear'),
      chat: (input) => command('ai_chat', { input })
    },
    updates: {
      status: () => command('updates_status'),
      install: () => command('updates_install'),
      onStatus: (callback) => subscribe<AppUpdateStatus>('updates/status', callback)
    },
    system: {
      getTheme: () => command('system_get_theme'),
      info: () => command('system_info'),
      memory: () => command('system_process_memory'),
      databaseSize: () => command('system_database_size'),
      setTitleBarTheme: (theme) => command('system_set_title_bar_theme', { theme }),
      revealLogs: () => command('system_reveal_logs'),
      openDatabaseDirectory: () => command('system_open_database_directory'),
      reloadClient: () => command('system_reload_client'),
      openDevtools: () => command('system_open_devtools'),
      revealPath: (path) => command('system_reveal_path', { path }),
      openExternal: (url) => command('system_open_external', { url }),
      openPath: (path) => command('system_open_path', { path }),
      openSettings: (section) => command('settings_open_window', { section: section ?? 'general' }),
      getGoogleClientId: () => command('oauth_google_client_id'),
      setGoogleClientId: (clientId) => command('oauth_set_google_client_id', { clientId })
    }
  }
}

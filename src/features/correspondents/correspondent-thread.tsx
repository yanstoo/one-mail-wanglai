import * as React from 'react'
import { CheckCheck, ChevronRight, Paperclip, PenLine, Plus } from 'lucide-react'

import { ContextMenu, useContextMenu } from '@renderer/components/context-menu'
import { formatRelativeTime } from '@renderer/components/mail/date-format'
import { subjectKey, useTranslation } from './use-translation'
import { cn } from '@renderer/lib/utils'
import type {
  CorrespondentProfile,
  CorrespondentThreadMessage,
  CorrespondentThreadResult
} from '@renderer/shared/types'

import { groupThreadByDay, threadMessageKey } from './correspondent-utils'

function Header({
  profile,
  unreadCount,
  marking,
  onMarkAllRead,
  onReply
}: {
  profile: CorrespondentProfile
  unreadCount: number
  marking: boolean
  onMarkAllRead: () => void
  onReply: () => void
}): React.JSX.Element {
  return (
    <header className="flex h-14 shrink-0 items-center gap-2 border-b border-border px-3">
      <span
        className="flex size-8 shrink-0 items-center justify-center rounded-full text-[13px] font-semibold text-white"
        style={{ backgroundColor: profile.accounts[0]?.color ?? '#2d70d2' }}
        aria-hidden="true"
      >
        {(profile.displayName?.trim() || profile.address).slice(0, 1).toUpperCase()}
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-[13px] font-semibold">
          {profile.alias?.trim() || profile.displayName?.trim() || profile.address}
        </p>
        <p className="truncate text-[10.5px] text-muted-foreground">
          {profile.address} · 往来 {profile.inboundCount + profile.outboundCount} 封
        </p>
      </div>
      <div className="flex items-center gap-1">
        {profile.accounts.slice(0, 2).map((account) => (
          <span
            key={account.accountId}
            className="rounded-[4px] px-1 text-[9px] font-bold leading-4 text-white"
            style={{ backgroundColor: account.color ?? '#2d70d2' }}
            title={`${account.badge} · ${account.email}`}
          >
            {account.badge}
          </span>
        ))}
        {profile.accounts.length > 2 ? (
          <span
            className="rounded-[4px] bg-muted px-1 text-[9px] font-semibold leading-4 text-muted-foreground"
            title={profile.accounts.map((account) => `${account.badge} · ${account.email}`).join('\n')}
          >
            +{profile.accounts.length - 2}
          </span>
        ) : null}
      </div>
      <button
        type="button"
        onClick={onMarkAllRead}
        disabled={unreadCount === 0 || marking}
        className="flex h-7 items-center gap-1 rounded-md border border-border px-1.5 text-[10.5px] text-muted-foreground transition-colors hover:bg-muted disabled:opacity-40"
        title={unreadCount > 0 ? `把这个人的 ${unreadCount} 封未读全部标为已读` : '没有未读邮件'}
      >
        <CheckCheck className="size-3.5" aria-hidden="true" />
        {marking ? '处理中…' : '全部已读'}
      </button>
      <button
        type="button"
        onClick={onReply}
        className="flex size-7 items-center justify-center rounded-md border border-border text-muted-foreground hover:bg-muted"
        title="新话题"
      >
        <Plus className="size-3.5" aria-hidden="true" />
      </button>
    </header>
  )
}

function ThreadRow({
  message,
  counterpart,
  selected,
  onSelect,
  onReply
}: {
  message: CorrespondentThreadMessage
  /** 对方身份：收件写「来自」，发件写「发给」 */
  counterpart: string
  selected: boolean
  onSelect: () => void
  onReply: () => void
}): React.JSX.Element {
  const { menu, open, close } = useContextMenu()
  const translation = useTranslation()
  const translationKey = subjectKey(message.source, message.messageId)
  const translatedSubject = translation.translationOf(translationKey)
  const translating = translation.pendingKey === translationKey
  const mine = message.direction === 'out'
  const subject = message.subject?.trim() || '(无主题)'
  // 只有收到的邮件才有未读概念；发件箱记录一律按已读展示
  const unread = !mine && !message.isRead
  const who = mine ? `发给 ${counterpart}` : `来自 ${counterpart}`
  const meta = [
    formatRelativeTime(message.sentAt),
    unread ? '未读' : '',
    message.isJunk ? '垃圾' : '',
    message.hasAttachment ? '附件' : ''
  ]
    .filter(Boolean)
    .join(' · ')

  return (
    <div className="relative">
      <button
        type="button"
        onClick={onSelect}
        onContextMenu={(event) =>
          open(event, [
            { label: '回复', onSelect: onReply },
            {
              label: translating ? '翻译中…' : translatedSubject ? '收起译文' : '翻译标题',
              disabled: translating,
              onSelect: () => void translation.translate(translationKey, subject)
            }
          ])
        }
        className={cn(
          'flex w-full flex-col items-stretch gap-0 border-b border-border px-2 py-1.5 text-left text-[12.5px] leading-[1.35] transition-colors',
          // 收件：左侧引用竖条；发件：右侧竖条 + 浅底，和 Thunderbird 扩展一致
          mine
            ? 'border-r-4 border-r-primary/70 bg-[var(--native-statusbar)] font-normal'
            : 'border-l-4 border-l-primary/70',
          'hover:bg-muted/60',
          selected && 'bg-primary/10',
          message.isJunk && 'opacity-90'
        )}
        title={subject}
      >
        <span
          className={cn(
            'block w-full truncate text-[11.5px] font-normal text-muted-foreground',
            unread && 'text-foreground'
          )}
        >
          {who}
        </span>
        <span className={cn('block w-full truncate', unread && 'font-bold')}>{subject}</span>
        {translatedSubject ? (
          <span className="block w-full truncate text-[11px] text-primary/80">{translatedSubject}</span>
        ) : null}
        <span className="mt-0.5 flex items-center gap-1 truncate text-[11px] font-normal text-muted-foreground">
          {meta}
          {unread ? (
            <span className="size-1.5 shrink-0 rounded-full bg-primary" aria-label="未读" />
          ) : null}
          {message.hasAttachment ? (
            <Paperclip className="size-3 shrink-0 opacity-70" aria-hidden="true" />
          ) : null}
          {selected ? (
            <ChevronRight className="ml-auto size-3.5 shrink-0 text-primary" aria-hidden="true" />
          ) : null}
        </span>
      </button>
      <ContextMenu menu={menu} onClose={close} />
    </div>
  )
}

export function CorrespondentThread({
  thread,
  loading,
  selectedKey,
  onSelectMessage,
  onReplyTo,
  onReply,
  onCompose,
  onMarkAllRead,
  marking
}: {
  thread: CorrespondentThreadResult | undefined
  loading: boolean
  selectedKey: string | null
  onSelectMessage: (message: CorrespondentThreadMessage) => void
  /** 右键某一封气泡时的「回复」：以该封为引用对象 */
  onReplyTo: (message: CorrespondentThreadMessage) => void
  onCompose: () => void
  onReply: () => void
  /** 一键把该联系人的全部未读标为已读 */
  onMarkAllRead: () => void
  marking: boolean
}): React.JSX.Element {
  const unreadCount = React.useMemo(
    () =>
      (thread?.messages ?? []).filter((message) => message.source === 'mail' && !message.isRead)
        .length,
    [thread]
  )
  const grouped = React.useMemo(() => groupThreadByDay(thread?.messages ?? []), [thread])

  if (!thread) {
    return (
      <section className="flex min-h-0 w-[380px] shrink-0 flex-col items-center justify-center border-r border-border bg-background text-[11.5px] text-muted-foreground">
        {loading ? '正在载入往来…' : '从左侧选择一个联系人'}
      </section>
    )
  }

  return (
    <section className="flex min-h-0 w-[380px] shrink-0 flex-col border-r border-border bg-background">
      <Header
        profile={thread.correspondent}
        unreadCount={unreadCount}
        marking={marking}
        onMarkAllRead={onMarkAllRead}
        onReply={onReply}
      />

      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        {grouped.map((bucket) => (
          <React.Fragment key={bucket.day}>
            <div className="sticky top-0 z-10 border-b border-border bg-muted/70 px-2 py-1 text-[10.5px] text-muted-foreground backdrop-blur">
              {bucket.day}
            </div>
            {bucket.items.map((message) => (
              <ThreadRow
                key={threadMessageKey(message)}
                message={message}
                counterpart={
                  thread.correspondent.alias?.trim() ||
                  thread.correspondent.displayName?.trim() ||
                  thread.correspondent.address
                }
                selected={selectedKey === threadMessageKey(message)}
                onSelect={() => onSelectMessage(message)}
                onReply={() => onReplyTo(message)}
              />
            ))}
          </React.Fragment>
        ))}
        {grouped.length === 0 ? (
          <p className="py-6 text-center text-[11px] text-muted-foreground">还没有往来记录</p>
        ) : null}
      </div>

      <footer className="shrink-0 border-t border-border bg-[var(--native-toolbar)] p-2">
        <button
          type="button"
          onClick={onCompose}
          className="flex w-full items-center justify-center gap-1.5 rounded-[10px] bg-primary py-2.5 text-[12.5px] font-semibold text-primary-foreground hover:opacity-90"
        >
          <PenLine className="size-3.5" aria-hidden="true" />
          写邮件给 {thread.correspondent.displayName?.trim() || thread.correspondent.address}
        </button>
      </footer>
    </section>
  )
}

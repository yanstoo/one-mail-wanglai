import * as React from 'react'
import { toast } from 'sonner'

import { AppErrorBoundary } from '@renderer/components/app-error-page'
import { useI18n } from '@renderer/lib/i18n'
import { createAccount } from '@renderer/pages/accounts/new/api'
import { queryClient } from '@renderer/lib/query-client'
import type { AccountCreateInput } from '@renderer/shared/types'

import { AddAccountForm } from './add-account-dialog'

/**
 * 在主窗口内以弹窗形式打开「添加账户」。
 *
 * 和设置一样，这里不再单独建无边框 WebView 窗口：无边框窗口没有系统标题栏，
 * 既不能拖动，也容易在不同平台上把自绘按钮和系统按钮叠在一起（Windows 上
 * 就是「白边框 + 两套按钮 + 空白内容」）。主窗口内弹窗只需要一个遮罩和
 * 一个右上角的关闭按钮。
 */
export function AddAccountDialogHost({
  open,
  onClose
}: {
  open: boolean
  onClose: () => void
}): React.JSX.Element | null {
  const { t } = useI18n()

  React.useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onClose])

  if (!open) return null

  async function handleSubmit(input: AccountCreateInput): Promise<void> {
    const account = await createAccount(input)
    toast.success(t('account.add.windowSaved', { email: account.email }))
    // 账号列表与往来索引立刻刷新，不必再回设置点「重新加载页面」
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['accounts'] }),
      queryClient.invalidateQueries({ queryKey: ['correspondents'] })
    ])
    onClose()
  }

  return (
    <>
      <div className="fixed inset-0 z-[70] bg-black/40" onClick={onClose} aria-hidden="true" />
      <div
        className="fixed inset-0 z-[71] flex items-center justify-center p-6"
        role="dialog"
        aria-modal="true"
        aria-label={t('account.add.title')}
      >
        <div className="relative flex h-[min(560px,85vh)] w-[min(520px,92vw)] flex-col overflow-hidden rounded-xl border border-border bg-background shadow-2xl">
          <div className="flex h-11 shrink-0 items-center justify-between border-b px-4">
            <span className="text-[13px] font-semibold">{t('account.add.title')}</span>
            <button
              type="button"
              onClick={onClose}
              aria-label={t('common.close')}
              title={t('common.close')}
              className="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M6 6l12 12M18 6L6 18" strokeLinecap="round" />
              </svg>
            </button>
          </div>
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden px-4 pt-3 pb-3">
            <AppErrorBoundary>
              <AddAccountForm
                onSubmit={handleSubmit}
                className="flex min-h-0 flex-1 flex-col"
                bodyClassName="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-1 pb-3"
                footerClassName="flex shrink-0 justify-end border-t pt-3"
              />
            </AppErrorBoundary>
          </div>
        </div>
      </div>
    </>
  )
}
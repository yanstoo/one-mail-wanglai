import * as React from 'react'
import { getCurrentWindow } from '@tauri-apps/api/window'

/**
 * 自绘窗口控制按钮。
 *
 * 只有「窗口装饰被配置文件关掉」的平台上才需要自绘，否则会和系统标题栏
 * 叠成两套按钮：
 * - macOS：系统交通灯（titleBarStyle: Overlay），不渲染；
 * - Linux：`tauri.linux.conf.json` 里 `decorations: false`，渲染；
 * - Windows：`tauri.windows.conf.json` 里同样 `decorations: false`，渲染。
 *
 * 注意平台值统一是 `macos` / `win32` / `linux`（与 main.css 的
 * `:root[data-platform='win32']` 对齐），不要再写 `windows`。
 */
export function WindowControls(): React.JSX.Element | null {
  const platform = typeof document !== 'undefined' ? document.documentElement.dataset.platform : undefined
  const [maximized, setMaximized] = React.useState(false)

  React.useEffect(() => {
    if (platform !== 'linux' && platform !== 'win32') return
    const win = getCurrentWindow()
    let disposed = false
    void win.isMaximized().then((value) => {
      if (!disposed) setMaximized(value)
    })
    const unlisten = win.onResized(() => {
      void win.isMaximized().then((value) => {
        if (!disposed) setMaximized(value)
      })
    })
    return () => {
      disposed = true
      void unlisten.then((fn) => fn())
    }
  }, [platform])

  if (platform !== 'linux' && platform !== 'win32') return null

  const win = getCurrentWindow()
  const run = (action: () => Promise<unknown>): void => {
    void action().catch((error: unknown) => {
      console.warn('window control failed', error)
    })
  }

  return (
    <div className="app-no-drag flex shrink-0 items-center gap-2" aria-label="窗口控制">
      {/* Linux / Windows 约定：最小化 → 最大化 → 关闭（关闭在最右） */}
      <button
        type="button"
        aria-label="最小化"
        title="最小化"
        onClick={() => run(() => win.minimize())}
        className="group flex size-3 items-center justify-center rounded-full bg-[#febc2e] hover:brightness-95"
      >
        <span className="text-[7px] font-bold leading-none text-black/50 opacity-0 transition-opacity group-hover:opacity-100">
          −
        </span>
      </button>
      <button
        type="button"
        aria-label={maximized ? '还原' : '最大化'}
        title={maximized ? '还原' : '最大化'}
        onClick={() => run(() => (maximized ? win.unmaximize() : win.maximize()))}
        className="group flex size-3 items-center justify-center rounded-full bg-[#28c840] hover:brightness-95"
      >
        <span className="text-[7px] font-bold leading-none text-black/50 opacity-0 transition-opacity group-hover:opacity-100">
          +
        </span>
      </button>
      <button
        type="button"
        aria-label="关闭"
        title="关闭"
        onClick={() => run(() => win.close())}
        className="group flex size-3 items-center justify-center rounded-full bg-[#ff5f57] hover:brightness-95"
      >
        <span className="text-[7px] font-bold leading-none text-black/50 opacity-0 transition-opacity group-hover:opacity-100">
          ×
        </span>
      </button>
    </div>
  )
}

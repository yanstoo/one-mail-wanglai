import './assets/main.css'

import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'

import App from './App'
import { createDesktopApi } from './lib/desktop-api'
import { initializeAppearance } from './lib/appearance'

window.api = createDesktopApi()

// 屏蔽 WebView 默认右键菜单（重新加载 / 检查元素等开发项）。
// 例外：输入类控件内、以及有选中文字时保留原生菜单，方便复制粘贴。
document.addEventListener('contextmenu', (event) => {
  const target = event.target as HTMLElement | null
  if (target?.closest('input, textarea, [contenteditable="true"]')) return
  const selection = window.getSelection()
  if (selection && !selection.isCollapsed && selection.toString().trim().length > 0) return
  event.preventDefault()
})

// 平台标识先用 navigator 兜底，随后由 Rust 的 system_info() 覆盖。
// WebView2（Windows）上 navigator.platform 可能报 "Linux x86_64"，
// 只用它判断会误判成 Linux，导致有系统标题栏的窗口里再叠一套自绘按钮。
document.documentElement.dataset.platform = getPlatform()

void initializeAppearance()
  .then(async () => {
    try {
      const info = await window.api.system.info()
      document.documentElement.dataset.platform = normalizePlatform(info.platform)
    } catch (error) {
      console.warn('Failed to read the platform from the backend.', error)
    }
  })
  .then(() => {
    createRoot(document.getElementById('root')!).render(
      <StrictMode>
        <App />
      </StrictMode>
    )
  })

/**
 * 归一成和 CSS 变量一致的三档：`macos` / `win32` / `linux`。
 *
 * 注意后端 `system_info().platform` 与 Node 一样返回 `win32`，而 CSS 里
 * `:root[data-platform='win32']` 预留了系统窗口按钮的宽度。之前前端写的是
 * `windows`，两边对不上，Windows 上标题栏右侧永远被系统按钮压住。
 */
function normalizePlatform(value: string | undefined): 'macos' | 'win32' | 'linux' {
  const text = (value ?? '').toLowerCase()
  if (text.includes('mac') || text.includes('darwin')) return 'macos'
  if (text.includes('win')) return 'win32'
  return 'linux'
}

function getPlatform(): 'macos' | 'win32' | 'linux' {
  const platform = navigator.platform.toLowerCase()
  if (platform.includes('mac')) return 'macos'
  if (platform.includes('win')) return 'win32'
  return 'linux'
}

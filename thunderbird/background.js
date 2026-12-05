/**
 * 在 Thunderbird 左侧「空间」(spaces) 工具栏里注册一个「往来」视图。
 *
 * spaces.create 自 Thunderbird 114 起可用；tabProperties 直接传一个扩展页面 URL，
 * 点按钮时就会在内容区打开我们的三栏页面（不是新标签页）。
 */
const SPACE_NAME = 'wanglai'
const SPACE_URL = 'space/index.html'

async function ensureSpace() {
  try {
    const spaces = await browser.spaces.query()
    if (spaces.some((space) => space.name === SPACE_NAME)) return

    const button = {
      title: '往来',
      defaultIcons: 'icons/icon.svg',
      badgeText: ''
    }
    try {
      await browser.spaces.create(SPACE_NAME, browser.runtime.getURL(SPACE_URL), button)
    } catch (error) {
      // 某些版本不接受 title，退回只传图标，避免整次注册失败
      console.warn('[wanglai] create space with title failed, retrying minimal', error)
      await browser.spaces.create(SPACE_NAME, browser.runtime.getURL(SPACE_URL), {
        defaultIcons: 'icons/icon.svg'
      })
    }
  } catch (error) {
    console.error('[wanglai] ensureSpace failed', error)
  }
}

browser.runtime.onInstalled.addListener(() => void ensureSpace())
browser.runtime.onStartup.addListener(() => void ensureSpace())
void ensureSpace()

/**
 * 请 Experiment API 隐藏空间页顶部的地址栏。
 * 该 API 不存在时（例如未加载 experiment 的旧环境）静默跳过。
 */
async function hideSpaceChrome() {
  try {
    await browser.wanglai.hideSpaceChrome()
  } catch (error) {
    console.warn('[wanglai] hideSpaceChrome unavailable', error)
  }
}

/**
 * 启动后切到「往来」空间（默认开启，可在扩展设置里关掉）。
 * 没有 WebExtension API 能切空间，只能走 Experiment 的 openSpace 点按钮。
 */
async function openWanglaiSpace() {
  let enabled = true
  try {
    const saved = await browser.storage.local.get('openSpaceOnStartup')
    enabled = saved?.openSpaceOnStartup !== false
  } catch (error) {
    console.warn('[wanglai] openSpaceOnStartup 读取失败', error)
  }
  if (!enabled) return
  // 等主窗口与空间工具栏就绪
  setTimeout(async () => {
    try {
      const result = await browser.wanglai.openSpace('wanglai')
      if (!result?.ok) console.warn('[wanglai] openSpace 未成功', result)
    } catch (error) {
      console.warn('[wanglai] openSpace 不可用', error)
    }
  }, 1500)
}

void openWanglaiSpace()
browser.runtime.onStartup?.addListener(() => void hideSpaceChrome())
browser.runtime.onInstalled?.addListener(() => void hideSpaceChrome())

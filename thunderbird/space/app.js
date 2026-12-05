/**
 * 往来视图（Thunderbird 扩展页三栏）
 *
 * 数据与动作全部来自 Thunderbird：
 * - 读邮件 → messages.query / messages.getFull
 * - 回复/转发 → compose.beginReply / beginForward（原生写信窗口）
 * - 已读 → messages.update
 *
 * 本页负责「按联系人聚合（不区分账号）+ 三栏布局 + 右栏正文渲染」。
 */

const MAX_PER_FOLDER = 800

const PAGE_LIMIT = 300
const SKIP_FOLDER_TYPES = new Set(['trash', 'templates'])
/** 视为「我发出的」文件夹类型：往来人取收件人/抄送 */
const OUTGOING_FOLDER_TYPES = new Set(['sent', 'outbox', 'drafts'])

const state = {
  self: new Set(),
  contacts: new Map(),
  selectedContact: null,
  selectedMessage: null,
  keyword: '',
  diagnostics: [],
  /** 账号短徽标：{ [accountId]: { label, color } } */
  badges: {},
  /** 账号元数据：{ [accountId]: { name, email } } */
  accountMap: {},
  /** 本封邮件是否允许加载远程图片 */
  allowRemoteImages: false,
  /** 用户偏好：永远加载远程图片（含垃圾邮件） */
  preferRemoteImages: false
}

const $ = (id) => document.getElementById(id)
const { buildContacts, emailOf, listContacts, nameOf, timeAgo } = window.WanglaiAggregate


/** 读取账号短徽标配置 */
async function loadPreferences() {
  try {
    const saved = await browser.storage.local.get('allowRemoteImages')
    state.preferRemoteImages = Boolean(saved?.allowRemoteImages)
  } catch (error) {
    /* 忽略 */
  }
}

async function loadBadges() {
  try {
    const saved = await browser.storage.local.get('badges')
    state.badges = saved?.badges || {}
  } catch (error) {
    diag(`读取徽标配置失败：${error}`)
  }
}


/** 诊断：Experiment API 是否可用、地址栏是否被标记隐藏 */
async function probeChrome() {
  // 页面每次打开都主动触发一次隐藏，避免后台脚本时序问题
  try {
    await browser.wanglai?.hideSpaceChrome?.()
  } catch (error) {
    diag(`hideSpaceChrome 调用失败：${error}`)
  }
  if (!browser.wanglai?.probe) {
    diag('Experiment API：不可用（扩展未以实验模式加载，或未开启 extensions.experiments.enabled）')
    return
  }
  try {
    const info = await browser.wanglai.probe()
    diag(
      `Experiment API：可用｜窗口 ${info.windows}｜地址栏 ${info.toolboxes} 条｜命中 ${info.marked} 条`
    )
    for (const url of info.urls.slice(0, 6)) diag(`  标签页 URL：${url}`)
    for (const item of info.details || []) {
      diag(`  工具条 ${item.id}｜ours=${item.ours}｜spec=${item.spec || '(空)'}${item.error ? '｜错误=' + item.error : ''}`)
    }
    if (info.toolboxes > 0 && info.marked === 0) {
      diag('  提示：命中了 0 条，说明 URL 前缀未匹配，请把上面的标签页 URL 发我')
    }
  } catch (error) {
    diag(`Experiment API 调用失败：${error}`)
  }
}

/* ---------------- 数据加载 ---------------- */

function flattenFolders(folders, out = []) {
  for (const folder of folders || []) {
    out.push(folder)
    flattenFolders(folder.subFolders, out)
  }
  return out
}

/**
 * 不同 Thunderbird 版本对「文件夹 id」的暴露方式不一样：
 * 新版本 folder.id 直接可用；旧版本要用 `${accountId}://${path}` 拼。
 * 这里一次性给出所有候选，逐个试。
 */
function folderIdCandidates(account, folder) {
  const out = []
  if (folder.id) out.push(folder.id)
  const accountId = folder.accountId || account.id
  const path = folder.path || ''
  if (accountId && path) {
    out.push(`${accountId}://${path}`)
    // path 本身以 "/" 开头时，上面会拼出 account1:///INBOX；再去掉一层斜杠试一次
    out.push(`${accountId}://${path.replace(/^\/+/, '')}`)
  }
  return [...new Set(out)]
}

/** 名称兜底：TB 对自定义命名的已发送/草稿夹常常给出 type="other" */
const SENT_NAME_RE = /(^|[\\s_\-])(sent|sent items|sent messages|已发送|已发出|发件箱|已发邮件)([\\s_\-]|$)/i
const DRAFT_NAME_RE = /(^|[\\s_\-])(drafts?|草稿|草稿箱)([\\s_\-]|$)/i
const OUTBOX_NAME_RE = /(^|[\\s_\-])(outbox|发件箱|待发送)([\\s_\-]|$)/i

/** 根据 type / specialUse 判断文件夹用途（旧版 API 没有 type，只能看 specialUse） */
function folderFlags(folder) {
  const special = (folder.specialUse || []).map((value) => String(value).toLowerCase())
  const type = String(folder.type || '').toLowerCase()
  const has = (name) => special.includes(name)
  const name = `${folder.name || ''} ${folder.path || ''}`

  let kind = 'other'
  if (type === 'drafts' || has('\\drafts') || DRAFT_NAME_RE.test(name)) kind = 'drafts'
  else if (type === 'outbox' || OUTBOX_NAME_RE.test(name)) kind = 'outbox'
  else if (type === 'sent' || has('\\sent') || SENT_NAME_RE.test(name)) kind = 'sent'
  else if (type === 'junk' || has('\\junk') || has('\\spam') || /(^|[\\s_\-])(junk|spam|垃圾|垃圾邮件|廣告)([\\s_\-]|$)/i.test(name)) kind = 'junk'

  const isSent = kind === 'sent' || kind === 'outbox' || kind === 'drafts'
  const isJunk = kind === 'junk'
  // 草稿与发件箱要显示在往来里，不能跳过；只跳过回收站与模板
  const skip = type === 'trash' || type === 'templates' || has('\\trash') || has('\\templates')
  return { isSent, isJunk, skip, kind }
}

function diag(message) {
  console.info('[wanglai]', message)
  state.diagnostics.push(message)
  const node = $('diag-log')
  if (node) node.textContent = state.diagnostics.join('\n')
}

/**
 * 优先用 folders API 拿权威 id（TB 121+）。这个 API 返回的 id 一定是 messages.* 认的格式。
 * 拿不到就返回空 Map，走后续的格式探测。
 */
async function loadAuthoritativeIds() {
  const map = new Map()
  const list = []
  if (!browser.folders?.query) {
    diag('folders API 不可用（旧版 Thunderbird）')
    return { map, list }
  }
  try {
    const folders = (await browser.folders.query({})) || []
    diag(`folders API 返回 ${folders.length} 个文件夹`)
    if (folders[0]) diag(`  folders 首项：${JSON.stringify(folders[0]).slice(0, 260)}`)
    for (const folder of folders) {
      if (!folder) continue
      if (folder.id) list.push(folder)
      if (!folder.id) continue
      map.set(`${folder.accountId}|${folder.path}`, folder.id)
      if (!map.has(folder.path)) map.set(folder.path, folder.id)
    }
    diag(`  folders 中带 id 的：${list.length} 个`)
  } catch (error) {
    diag(`folders API 查询失败：${error}`)
  }
  return { map, list }
}

/** 探测：对同一个文件夹依次尝试各种 id 格式与取信方式，把结果逐条写进诊断 */
async function probeFolder(account, folder, authoritative) {
  const accountId = folder.accountId || account.id
  const path = folder.path || ''
  const apiId = authoritative.map?.get(`${accountId}|${path}`) || authoritative.map?.get(path)
  const apiMatches = (authoritative.list || []).filter(
    (item) => item.path === path || (item.accountId === accountId && item.path === path)
  )
  const candidates = [
    ['foldersApi-map', apiId],
    ['foldersApi-samePath', apiMatches[0]?.id],
    ['folder.id', folder.id],
    ['acc://path', `${accountId}://${path}`],
    ['acc://path-nolead', `${accountId}://${path.replace(/^\/+/, '')}`],
    ['acc//path', `${accountId}//${path}`],
    ['acc:path', `${accountId}:${path}`],
    ['path', path],
    ['acc://enc', `${accountId}://${encodeURIComponent(path)}`],
    ['acc://enc-nolead', `${accountId}://${encodeURIComponent(path.replace(/^\/+/, ''))}`],
    ['acc://name', folder.name ? `${accountId}://${folder.name}` : ''],
    ['name', folder.name]
  ].filter(([, value]) => typeof value === 'string' && value.length > 0)

  for (const [label, id] of candidates) {
    for (const [method, call] of [
      ['list', () => browser.messages.list(id)],
      ['query', () => browser.messages.query({ folderId: id })]
    ]) {
      try {
        const messages = await collectMessages(call)
        if (Array.isArray(messages)) {
          diag(`  探测 ${label}/${method} → 成功，${messages.length} 封`)
          if (messages.length > 0) return { method, id, messages }
        }
      } catch (error) {
        diag(`  探测 ${label}/${method} → ${String(error).replace(/^Error:\s*/, '')}`)
      }
    }
  }
  return null
}

/**
 * TB 121+ 的 messages.list() / messages.query() 返回的是 MessageList 对象
 * （{ id, messages: [...] }），不是数组；旧版才是数组。两种都接受。
 */
function normalizeMessages(result) {
  if (Array.isArray(result)) return result
  if (result && Array.isArray(result.messages)) return result.messages
  return null
}

/** 读取一个文件夹的邮件头；按候选 id 依次尝试 list 与 query */
/**
 * 把 MessageList 翻页取完（最多 cap 封）。
 * list/query 默认只返回一页，靠 continueList(listId) 继续拉。
 */
async function collectMessages(call, cap = MAX_PER_FOLDER) {
  const first = await call()
  if (Array.isArray(first)) return first.slice(0, cap)
  const all = [...(first?.messages ?? [])]
  let current = first
  let guard = 0
  while (current?.id && all.length < cap && guard < 50) {
    guard += 1
    const before = all.length
    let next = null
    try {
      next = await browser.messages.continueList(current.id)
    } catch {
      break
    }
    const chunk = normalizeMessages(next)
    if (!chunk || chunk.length === 0) break
    all.push(...chunk)
    current = next
    if (all.length === before) break
  }
  return all.slice(0, cap)
}

async function loadFolderMessages(account, folder, authoritative) {
  const ids = folderIdCandidates(account, folder)
  const apiId =
    authoritative?.map?.get(`${folder.accountId || account.id}|${folder.path}`) ||
    authoritative?.map?.get(folder.path)
  if (apiId) ids.unshift(apiId)
  if (ids.length === 0) throw new Error('拿不到文件夹 id（folder.id 与 accountId/path 都为空）')
  let lastError = null
  for (const id of ids) {
    for (const call of [
      () => browser.messages.list(id),
      () => browser.messages.query({ folderId: id })
    ]) {
      try {
        const messages = await collectMessages(call)
        if (messages && messages.length >= 0) return { messages, id }
      } catch (error) {
        lastError = error
      }
    }
  }
  throw lastError ?? new Error('未知错误')
}

/** 全局兜底：不分文件夹，直接查全部邮件，再按 header.folder 归类 */
async function loadEverything() {
  let messages = []
  const attempts = [
    ['query({})', () => browser.messages.query({})],
    ['query({messagesPerPage:1000})', () => browser.messages.query({ messagesPerPage: 1000 })],
    ['query({includeSubFolders:true})', () => browser.messages.query({ includeSubFolders: true })],
    ['query({accountId:account1})', () => browser.messages.query({ accountId: 'account1' })],
    ['query({accountId:account2})', () => browser.messages.query({ accountId: 'account2' })],
    ['query({accountId:account3})', () => browser.messages.query({ accountId: 'account3' })]
  ]
  for (const [label, call] of attempts) {
    try {
      const result = await collectMessages(call, MAX_PER_FOLDER * 8)
      if (result && result.length > 0) {
        diag(`全局查询命中：${label} → ${result.length} 封`)
        messages = result
        break
      }
      diag(`全局查询 ${label} → 0 封（或返回空列表）`)
    } catch (error) {
      diag(`全局查询 ${label} → ${String(error).replace(/^Error:\s*/, '')}`)
    }
  }
  if (!Array.isArray(messages) || messages.length === 0) {
    diag('所有全局查询都没有结果')
    return null
  }
  diag(`全局查询：${messages.length} 封（不依赖文件夹 id）`)

  const grouped = new Map()
  for (const header of messages.slice(0, MAX_PER_FOLDER * 8)) {
    const folder = header.folder || {}
    const key = folder.path || folder.name || 'unknown'
    const flags = folderFlags(folder)
    if (flags.skip) continue
    if (!grouped.has(key)) {
      grouped.set(key, {
        type: flags.kind,
        path: key,
        messages: []
      })
    }
    grouped.get(key).messages.push(header)
  }
  const folders = [...grouped.values()]
  const total = folders.reduce((sum, item) => sum + item.messages.length, 0)
  diag(`全局归类：${folders.length} 个文件夹 / ${total} 封`)
  return { folders }
}

async function loadAll() {
  state.diagnostics = []
  setStatus('正在扫描本地邮件…')
  const foldersForAggregate = []
  let scanned = 0
  let folderCount = 0

  const authoritative = await loadAuthoritativeIds()
  let probed = false

  try {
    const accounts = await browser.accounts.list(true)
    diag(`账号数：${accounts.length}`)
    for (const account of accounts) {
      state.accountMap[String(account.id)] = {
        name: account.name || account.email || '',
        email: account.email || ''
      }
    }
    for (const account of accounts) {
      const identities = account.identities ?? []
      for (const identity of identities) {
        const email = emailOf(identity.email)
        if (email) state.self.add(email)
      }
      if (account.email) state.self.add(emailOf(account.email))

      const folders = flattenFolders(account.rootFolder?.subFolders ?? account.folders ?? [])
      // 有些版本子文件夹不带 accountId，补齐后才能在联系人上挂账号徽标
      for (const folder of folders) {
        if (!folder.accountId) folder.accountId = account.id
      }
      diag(`账号 ${account.email || account.id}：${folders.length} 个文件夹`)
      if (folders.length > 0 && !state.loggedKeys) {
        state.loggedKeys = true
        diag(`  首个文件夹字段：${Object.keys(folders[0]).join(', ')}`)
        diag(`  首个 folder.id = ${JSON.stringify(folders[0].id)}（${typeof folders[0].id}）`)
      }

      for (const folder of folders) {
        const flags = folderFlags(folder)
        if (flags.skip) continue
        folderCount += 1
        try {
          // 第一个文件夹做一次完整探测，把每种格式的结果都写进诊断
          if (!probed) {
            probed = true
            const hit = await probeFolder(account, folder, authoritative)
            if (hit) {
              diag(`  首选探测命中：${hit.method}(${hit.id})`)
              const sliced = hit.messages.slice(0, MAX_PER_FOLDER)
              scanned += sliced.length
              foldersForAggregate.push({
                type: flags.kind,
                path: folder.path,
                accountId: account.id,
                messages: sliced
              })
              continue
            }
          }
          const { messages, id } = await loadFolderMessages(account, folder, authoritative)
          const sliced = messages.slice(0, MAX_PER_FOLDER)
          diag(`  ${folder.path || folder.name}｜type=${folder.type || '-'}｜kind=${flags.kind}｜${sliced.length} 封`)
          scanned += sliced.length
          foldersForAggregate.push({
            type: flags.kind,
            path: folder.path,
            accountId: account.id,
            messages: sliced
          })
          diag(`  ${folder.path || folder.name}：${sliced.length} 封（id=${id}）`)
        } catch (error) {
          diag(
            `  ! ${folder.path || folder.name} 读取失败：${error}（候选 id=${folderIdCandidates(account, folder).join(' | ') || '空'}）`
          )
        }
      }
    }
  } catch (error) {
    diag(`读取账号失败：${error}`)
    setStatus(`读取账号失败：${error}`)
    return
  }

  // 兜底：一个文件夹都没读到（folder.id 缺失、id 格式不对等），
  // 直接全局查一次，用每封邮件自带的 folder 对象分组。
  if (scanned === 0) {
    const fallback = await loadEverything()
    if (fallback) foldersForAggregate.push(...fallback.folders)
  }

  state.contacts = buildContacts(foldersForAggregate, state.self)
  diag(`合计扫描 ${scanned} 封 / ${folderCount} 个文件夹，得到 ${state.contacts.size} 位联系人`)
  setStatus(`已扫描 ${scanned} 封 · ${state.contacts.size} 位联系人`)
  renderContacts()

  if (state.contacts.size === 0) {
    setStatus('没有扫到任何往来邮件，展开下方「诊断」看看是哪个环节为空')
  }
}

/* ---------------- 渲染 ---------------- */

function setStatus(text) {
  $('status').textContent = text
}


/* ---------------- 徽标 ---------------- */

/** 域名标签：mail.google.com → google */
function domainLabel(email) {
  const host = String(email || '').split('@')[1] || ''
  const parts = host.split('.').filter(Boolean)
  if (parts.length < 2) return host
  return parts[parts.length - 2]
}

const PALETTE = ['#2d70d2', '#e5534b', '#2f8f8a', '#e08a1e', '#5a63c8', '#3aa657', '#8b5cf6', '#0ea5e9']
function autoColor(seed) {
  const text = String(seed || '')
  let sum = 0
  for (const ch of text) sum += ch.codePointAt(0) || 0
  return PALETTE[sum % PALETTE.length]
}

/** 联系人的账号徽标：优先用配置值，否则按账号名自动生成（G / QQ / 公司…） */
function pickAccountBadge(entry) {
  const ids = [...(entry.accounts || [])]
  if (ids.length === 0) {
    for (const item of entry.messages || []) {
      if (item.accountId) ids.push(item.accountId)
    }
  }
  for (const id of ids) {
    const saved = state.badges[String(id)]
    const meta = state.accountMap[String(id)] || {}
    if (saved?.label) {
      return { label: saved.label, color: saved.color || autoColor(entry.email), accountLabel: saved.accountLabel }
    }
    const seed = meta.name || meta.email || String(id)
    if (!seed) continue
    const label = String(seed)
      .replace(/[^0-9A-Za-z\u4e00-\u9fa5]/g, '')
      .slice(0, 2)
      .toUpperCase()
    if (label) return { label, color: autoColor(seed), accountLabel: meta.name || meta.email || label }
  }
  return null
}

function renderContacts() {
  const list = $('contact-list')
  list.innerHTML = ''
  const rows = listContacts(state.contacts, state.keyword)
  $('contact-count').textContent = String(rows.length)
  const withBadge = rows.filter((entry) => pickAccountBadge(entry)).length
  diag(`联系人 ${rows.length}，带账号徽标 ${withBadge}；账号表 ${Object.keys(state.accountMap).length}`)

  for (const entry of rows) {
    const li = document.createElement('li')
    li.className = 'contact' + (state.selectedContact === entry.email ? ' active' : '')
    li.dataset.email = entry.email

    // 左侧：头像 + 账号短徽标（右下角）+ 域名徽标（头像下）
    const avatarWrap = document.createElement('div')
    avatarWrap.className = 'avatar-wrap'
    const avatar = document.createElement('span')
    avatar.className = 'avatar'
    avatar.textContent = (entry.name || entry.email).slice(0, 1).toUpperCase()
    avatarWrap.append(avatar)

    const accountBadge = pickAccountBadge(entry)
    if (accountBadge) {
      const chip = document.createElement('span')
      chip.className = 'account-badge'
      // 最多 6 个字符，超出截断
      const label = String(accountBadge.label || '')
      chip.textContent = label.length > 6 ? label.slice(0, 6) : label
      chip.style.background = accountBadge.color
      chip.title = accountBadge.accountLabel || label
      avatarWrap.append(chip)
    }
    li.append(avatarWrap)

    // 中间：名称 + 摘要
    const main = document.createElement('div')
    main.className = 'contact-main'
    const line1 = document.createElement('div')
    line1.className = 'contact-line1'
    const name = document.createElement('span')
    name.className = 'contact-name'
    name.textContent = entry.name || entry.email
    const ago = document.createElement('span')
    ago.className = 'contact-ago'
    ago.textContent = timeAgo(entry.lastAt)
    line1.append(name, ago)

    const sub = document.createElement('div')
    sub.className = 'contact-sub'
    const last = entry.messages[0]
    sub.textContent = last?.header.subject || '（无主题）'
    main.append(line1, sub)

    li.append(main)

    // 域名徽标：固定在条目右下角，不参与文字排版
    const domain = domainLabel(entry.email)
    if (domain) {
      const chip = document.createElement('span')
      chip.className = 'domain-badge'
      chip.textContent = domain
      chip.style.background = autoColor(entry.email)
      chip.title = entry.email
      li.append(chip)
    }

    if (entry.unread > 0) {
      const badge = document.createElement('span')
      badge.className = 'badge'
      badge.textContent = String(entry.unread)
      li.append(badge)
    }
    li.addEventListener('click', () => selectContact(entry.email))
    list.append(li)
  }

  if (state.selectedContact && state.contacts.has(state.selectedContact)) {
    selectContact(state.selectedContact, true)
  }
}

function selectContact(email, keepMessage = false) {
  const entry = state.contacts.get(email)
  if (!entry) return
  state.selectedContact = email
  if (!keepMessage) state.selectedMessage = null
  for (const node of document.querySelectorAll('.contact')) {
    node.classList.toggle('active', node.dataset.email === email)
  }
  $('thread-title').textContent = `${entry.name || entry.email} · ${entry.messages.length} 封`
  $('mark-all').disabled = entry.unread === 0
  renderThread(entry)
  if (!keepMessage) resetReader()
}

function renderThread(entry) {
  const list = $('thread-list')
  list.innerHTML = ''
  // 倒序：最新的在最上面（用户要求）
  const messages = entry.messages.slice(0, PAGE_LIMIT)
  let lastDay = ''
  for (const item of messages) {
    const when = new Date(item.header.date)
    const day = when.toLocaleDateString()
    if (day !== lastDay) {
      lastDay = day
      const divider = document.createElement('li')
      divider.className = 'day'
      divider.textContent = day
      list.append(divider)
    }
    const li = document.createElement('li')
    li.className =
      'bubble ' +
      (item.outgoing ? 'out' : 'in') +
      (item.header.read ? '' : ' unread') +
      (item.folderType === 'junk' ? ' junk' : '') +
      (state.selectedMessage?.id === item.header.id ? ' selected' : '')
    li.dataset.messageId = String(item.header.id)

    const who = document.createElement('span')
    who.className = 'who'
    who.textContent = item.outgoing
      ? `发给 ${(item.header.recipients ?? []).join(', ') || '（无收件人）'}`
      : item.header.author || '（未知发件人）'

    const subject = document.createElement('span')
    subject.className = 'subject'
    subject.textContent = item.header.subject || '（无主题）'

    const meta = document.createElement('span')
    meta.className = 'when'
    const kindLabel =
      item.folderType === 'drafts' ? ' · 草稿' : item.folderType === 'outbox' ? ' · 发件箱' : ''
    meta.textContent = `${when.toLocaleString()}${item.header.read ? '' : ' · 未读'}${kindLabel}${
      item.folderType === 'junk' ? ' · 垃圾' : ''
    }`
    if (!item.header.read) {
      const dot = document.createElement('span')
      dot.className = 'unread-dot'
      li.prepend(dot)
    }
    const body = document.createElement('div')
    body.className = 'bubble-body'
    body.append(who, subject, meta)

    const arrow = document.createElement('span')
    arrow.className = 'bubble-arrow'
    arrow.textContent = '❯'

    li.append(body, arrow)
    li.addEventListener('click', () => {
      state.selectedMessage = item.header.id
      for (const node of document.querySelectorAll('.bubble')) {
        node.classList.toggle('selected', node.dataset.messageId === String(item.header.id))
      }
      void openMessage(item.header)
    })
    list.append(li)
  }
}

function resetReader() {
  $('reader').hidden = true
  $('reader-empty').hidden = false
  $('reader-body').innerHTML = ''
}

async function openMessage(header) {
  state.selectedMessage = header
  $('reader-empty').hidden = true
  $('reader').hidden = false
  $('reader-subject').textContent = header.subject || '（无主题）'
  $('reader-meta').textContent = [
    `发件人：${header.author || '（未知）'}`,
    header.recipients?.length ? `收件人：${header.recipients.join(', ')}` : '',
    header.ccList?.length ? `抄送：${header.ccList.join(', ')}` : '',
    `时间：${new Date(header.date).toLocaleString()}`
  ]
    .filter(Boolean)
    .join('\n')
  const toggle = document.querySelector('[data-act="toggle-read"]')
  if (toggle) toggle.textContent = header.read ? '标记未读' : '标记已读'

  // 垃圾邮件默认不加载远程图片（防追踪），普通邮件直接渲染
  const junk =
    header.folder?.type === 'junk' ||
    String(header.folder?.name || '').toLowerCase() === 'junk'
  state.allowRemoteImages = !junk || state.preferRemoteImages

  $('reader-body').textContent = '正在读取正文…'
  try {
    const part = await browser.messages.getFull(header.id)
    const body = collectBody(part)
    if (body.html) renderHtml(body.html, body.images, state.allowRemoteImages, body.files)
    else if (body.text) renderText(body.text)
    else renderText('（这封邮件没有可显示的正文）')
  } catch (error) {
    renderText(`读取正文失败：${error}`)
  }

  if (!header.read) {
    try {
      await browser.messages.update(header.id, { read: true })
      header.read = true
      const entry = state.contacts.get(state.selectedContact)
      if (entry) {
        entry.unread = entry.messages.filter((item) => !item.outgoing && !item.header.read).length
        renderContacts()
      }
    } catch (error) {
      diag(`标记已读失败：${error}`)
    }
  }
}

/** base64 → UTF-8 文本 */
function b64ToText(input, charset) {
  try {
    const binary = atob(input.replace(/\s+/g, ''))
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
    return new TextDecoder(charset || 'utf-8').decode(bytes)
  } catch (error) {
    return ''
  }
}

/** 图片部件转 base64：解码过的二进制字符串与原始 base64 都要能处理 */
function toBase64(node, body) {
  if ((node.encoding || '').toLowerCase() === 'base64') return body.replace(/\s+/g, '')
  try {
    let binary = ''
    for (let i = 0; i < body.length; i += 1) {
      binary += String.fromCharCode(body.charCodeAt(i) & 0xff)
    }
    return btoa(binary)
  } catch (error) {
    return ''
  }
}

/** 抽出正文（HTML/纯文本）与内嵌图片（cid → data URL） */
function collectBody(part) {
  const out = { html: '', text: '', images: new Map(), files: new Map(), count: 0 }
  const decodeText = (node, body) => {
    if ((node.encoding || '').toLowerCase() === 'base64') {
      const charset = String(node.contentType || '').split('charset=')[1]
      return b64ToText(body, charset && charset.replace(/[;"']/g, '').trim())
    }
    return body
  }
  const walk = (node) => {
    if (!node) return
    const type = (node.contentType || '').toLowerCase()
    const body = typeof node.body === 'string' ? node.body : ''
    if (type === 'text/html' && !out.html && body) out.html = decodeText(node, body)
    if (type === 'text/plain' && !out.text && body) out.text = decodeText(node, body)
    if (type.startsWith('image/') && body) {
      const raw = node.headers?.['content-id']
      const cid = String(Array.isArray(raw) ? raw[0] : raw || '')
        .replace(/[<>]/g, '')
        .trim()
      const base64 = toBase64(node, body)
      if (base64) {
        const url = `data:${type};base64,${base64}`
        if (cid) out.images.set(cid.toLowerCase(), url)
        const name = String(node.name || node.headers?.['x-attachment-name'] || '').trim()
        if (name) out.files.set(name.toLowerCase(), url)
        if (cid || name) out.count += 1
      }
    }
    for (const child of node.parts ?? []) walk(child)
  }
  walk(part)
  if (!out.html && !out.text) out.text = ''
  return out
}

/** 重写正文里的 cid: 图片；按需拦掉远程图片 */
function prepareHtml(html, images, allowRemote, files) {
  let output = html
  // 有些邮件用附件名当 src（image.png123），不是 cid:
  for (const [name, dataUrl] of files || new Map()) {
    const pattern = new RegExp(`src=["']${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["']`, 'gi')
    output = output.replace(pattern, `src="${dataUrl}"`)
  }
  for (const [cid, dataUrl] of images) {
    const variants = new Set([cid, encodeURIComponent(cid), cid.replace(/@/g, '%40')])
    for (const variant of variants) {
      const pattern = new RegExp(`cid:${variant.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'gi')
      output = output.replace(pattern, dataUrl)
    }
  }

  let blocked = 0
  if (!allowRemote) {
    output = output.replace(/<img\b[^>]*>/gi, (tag) => {
      const src = /src\s*=\s*["']?(https?:[^"'\s>]+)/i.exec(tag)
      if (!src) return tag
      blocked += 1
      const placeholder = tag.replace(/src\s*=\s*["']?[^"'\s>]+/i, 'data-wl-src=""')
      return placeholder.replace(/>$/, ' style="display:none">')
    })
  }
  return { html: output, blocked }
}

function renderHtml(html, images, allowRemote, files) {
  const { html: prepared, blocked } = prepareHtml(html, images || new Map(), allowRemote, files)
  const body = $('reader-body')
  body.replaceChildren()

  if (blocked > 0) {
    const note = document.createElement('div')
    note.className = 'remote-note'
    const text = document.createElement('span')
    text.textContent = `已阻止 ${blocked} 张远程图片（避免对方追踪）`
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = '显示图片'
    button.addEventListener('click', () => {
      state.allowRemoteImages = true
      renderHtml(html, images, true, files)
    })
    note.append(text, button)
    body.append(note)
  }

  // sandbox iframe：不执行脚本、不同源，避免邮件 HTML 影响扩展页面
  const frame = document.createElement('iframe')
  frame.setAttribute('sandbox', '')
  frame.srcdoc = prepared
  body.append(frame)
}

/**
 * 在独立窗口打开（无地址栏、无标签栏）。
 *
 * 空间栏里的标签页顶部地址栏是 Thunderbird 自己的 chrome，
 * spaces.create 的 tabProperties 只接受 url / cookieStoreId / linkHandler，
 * 扩展没有权限把它隐藏；要用「完全没有地址栏」的形态，只能走 popup 窗口。
 */
async function openAsPopup() {
  try {
    const url = browser.runtime.getURL('space/index.html')
    await browser.windows.create({ type: 'popup', url, width: 1360, height: 860 })
  } catch (error) {
    diag(`打开独立窗口失败：${error}`)
  }
}

/* ---------------- 动作（全部交给 Thunderbird） ---------------- */

async function onAction(action) {
  const header = state.selectedMessage
  if (!header) return
  try {
    if (action === 'reply') await browser.compose.beginReply(header.id, 'replyToSender')
    if (action === 'reply-all') await browser.compose.beginReply(header.id, 'replyToAll')
    if (action === 'forward') await browser.compose.beginForward(header.id)
    if (action === 'open-native') {
      await browser.messageDisplay.open({ messageId: header.id })
      return
    }
    if (action === 'toggle-read') {
      const next = !header.read
      await browser.messages.update(header.id, { read: next })
      header.read = next
      const entry = state.contacts.get(state.selectedContact)
      if (entry) {
        entry.unread = entry.messages.filter((item) => !item.outgoing && !item.header.read).length
        renderContacts()
      }
      document.querySelector('[data-act="toggle-read"]').textContent = next ? '标记未读' : '标记已读'
    }
  } catch (error) {
    setStatus(`操作失败：${error}`)
    diag(`操作 ${action} 失败：${error}`)
  }
}

async function markAllRead() {
  const entry = state.contacts.get(state.selectedContact)
  if (!entry) return
  const unread = entry.messages.filter((item) => !item.outgoing && !item.header.read)
  await Promise.all(
    unread.map((item) =>
      browser.messages.update(item.header.id, { read: true }).then(() => {
        item.header.read = true
      })
    )
  )
  entry.unread = 0
  renderContacts()
}

/* ---------------- 事件绑定 ---------------- */

document.addEventListener('DOMContentLoaded', () => {
  $('refresh').addEventListener('click', () => void loadAll())
  $('popup')?.addEventListener('click', () => void openAsPopup())
  $('badges')?.addEventListener('click', () => void browser.runtime.openOptionsPage())

  $('version').textContent = 'v' + (browser.runtime.getManifest().version || '?')
  void loadBadges()
  void probeChrome()
  browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.badges) {
      state.badges = changes.badges.newValue || {}
      renderContacts()
    }
  })

  $('mark-all').addEventListener('click', () => void markAllRead())
  $('search').addEventListener('input', (event) => {
    state.keyword = event.target.value
    renderContacts()
  })
  for (const button of document.querySelectorAll('.actions button')) {
    button.addEventListener('click', () => void onAction(button.dataset.act))
  }
  void loadPreferences()
  void loadAll()

  try {
    browser.messages.onNewMailReceived.addListener(() => {
      setStatus('有新邮件，正在更新…')
      window.setTimeout(() => void loadAll(), 2000)
    })
  } catch (error) {
    diag(`onNewMailReceived 不可用：${error}`)
  }
})

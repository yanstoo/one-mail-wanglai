/**
 * 往来聚合（纯函数，无 DOM / 无 Thunderbird 依赖）。
 *
 * 口径与桌面版一致：
 *   - 收到的邮件（inbox / archives / 普通文件夹 / junk）：往来人 = 发件人
 *   - 自己发出的邮件（sent / outbox / drafts）：往来人 = 收件人 + 抄送
 *   - 自己的地址永远排除
 *   - 不区分账号：同一邮箱地址在不同账号下出现，合并为同一个联系人
 */
;(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.WanglaiAggregate = factory()
})(typeof self !== 'undefined' ? self : this, function () {
  /** 从 "Name <user@example.com>" / "user@example.com" 里取小写邮箱 */
  function emailOf(address) {
    if (!address) return ''
    const match = /\b([^\s<>",;]+@[^\s<>",;]+)/.exec(address)
    return (match ? match[1] : String(address)).trim().toLowerCase()
  }

  /** 取显示名；没有名字时返回邮箱 */
  function nameOf(address) {
    if (!address) return ''
    const match = /^(.*?)<[^>]+>/.exec(address)
    const name = match ? match[1].trim().replace(/^["']|["']$/g, '') : ''
    return name || emailOf(address)
  }

  /** 地址数组 → 去重小写邮箱数组（元素可能是字符串或 { email }） */
  function parseAddressList(list) {
    const out = []
    for (const item of list || []) {
      const value = typeof item === 'string' ? item : item && item.email ? item.email : ''
      const email = emailOf(value)
      if (email && !out.includes(email)) out.push(email)
    }
    return out
  }

  /**
   * @param {Array} folders 形如 [{ type, messages: Header[] }]
   *        type: 'sent' 表示自己发出；其余按「收到」处理
   * @param {Set<string>} selfEmails 自己的地址
   * @returns {Map<string, {email,name,lastAt,unread,messages}>}
   */
  function buildContacts(folders, selfEmails) {
    const contacts = new Map()
    const self = selfEmails instanceof Set ? selfEmails : new Set(selfEmails || [])

    for (const folder of folders || []) {
      const outgoing = folder.type === 'sent' || folder.type === 'outbox' || folder.type === 'drafts'
      for (const header of folder.messages || []) {
        const targets = outgoing
          ? [...parseAddressList(header.recipients), ...parseAddressList(header.ccList)]
          : [emailOf(header.author)]

        for (const email of targets) {
          if (!email || self.has(email)) continue
          let entry = contacts.get(email)
          if (!entry) {
            entry = {
              email,
              name: outgoing ? email : nameOf(header.author) || email,
              lastAt: 0,
              unread: 0,
              messages: [],
              accounts: new Set()
            }
            contacts.set(email, entry)
          }
          if (!outgoing && !entry.name) entry.name = nameOf(header.author) || email
          const when = header.date ? new Date(header.date).getTime() : 0
          if (Number.isFinite(when)) entry.lastAt = Math.max(entry.lastAt, when)
          entry.messages.push({ header, outgoing, folderType: folder.type, accountId: folder.accountId })
          if (folder.accountId) entry.accounts.add(folder.accountId)
          if (!outgoing && !header.read) entry.unread += 1
        }
      }
    }

    for (const entry of contacts.values()) {
      entry.messages.sort((a, b) => new Date(b.header.date) - new Date(a.header.date))
    }
    return contacts
  }

  /** 联系人列表（按最近邮件倒序，可按关键词过滤） */
  function listContacts(contacts, keyword) {
    const text = String(keyword || '').trim().toLowerCase()
    return [...contacts.values()]
      .filter((entry) => !text || entry.email.includes(text) || String(entry.name || '').toLowerCase().includes(text))
      .sort((a, b) => b.lastAt - a.lastAt)
  }

  /** 相对时间：刚刚 / N 分钟前 / N 小时前 / N 天前 / 日期 */
  function timeAgo(timestamp, now = Date.now()) {
    const value = Number(timestamp)
    if (!Number.isFinite(value) || value <= 0) return ''
    const diff = now - value
    if (diff < 60 * 1000) return '刚刚'
    if (diff < 60 * 60 * 1000) return `${Math.floor(diff / 60000)} 分钟前`
    if (diff < 24 * 60 * 60 * 1000) return `${Math.floor(diff / 3600000)} 小时前`
    if (diff < 30 * 24 * 60 * 60 * 1000) return `${Math.floor(diff / 86400000)} 天前`
    return new Date(value).toLocaleDateString()
  }

  return { emailOf, nameOf, parseAddressList, buildContacts, listContacts, timeAgo }
})

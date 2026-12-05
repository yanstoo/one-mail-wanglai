/** 账号短徽标设置：按 accountId 存 { label, color, accountLabel } */

const DEFAULT_PALETTE = ['#2d70d2', '#e5534b', '#2f8f8a', '#e08a1e', '#5a63c8', '#3aa657', '#8b5cf6', '#0ea5e9']

function autoColor(seed) {
  const text = String(seed || '')
  let sum = 0
  for (const ch of text) sum += ch.codePointAt(0) || 0
  return DEFAULT_PALETTE[sum % DEFAULT_PALETTE.length]
}

const $ = (id) => document.getElementById(id)

function accountRow(account, saved) {
  const row = document.createElement('div')
  row.className = 'account'
  row.dataset.accountId = String(account.id)

  const who = document.createElement('div')
  who.className = 'who'
  const email = document.createElement('div')
  email.className = 'email'
  email.textContent = account.defaultIdentity?.email || account.name || `账号 ${account.id}`
  const name = document.createElement('div')
  name.className = 'name'
  name.textContent = account.name || ''
  who.append(email, name)

  const label = document.createElement('input')
  label.type = 'text'
  label.maxLength = 10
  label.placeholder = '短徽标'
  label.value = saved?.label || ''
  label.dataset.role = 'label'

  const color = document.createElement('input')
  color.type = 'color'
  color.value = saved?.color || autoColor(email.textContent)
  color.dataset.role = 'color'

  row.append(who, label, color)
  return row
}

async function main() {
  const container = $('accounts')
  const [accounts, saved] = await Promise.all([
    browser.accounts.list(true),
    browser.storage.local.get('badges')
  ])
  const badges = saved?.badges || {}

  for (const account of accounts) {
    container.append(accountRow(account, badges[String(account.id)]))
  }
  if (!accounts.length) {
    const empty = document.createElement('p')
    empty.textContent = '还没有账号。'
    container.append(empty)
  }

  const openSpace = $('open-space')
  try {
    const saved = await browser.storage.local.get('openSpaceOnStartup')
    openSpace.checked = saved?.openSpaceOnStartup !== false
  } catch (error) {
    /* 忽略 */
  }

  const allowRemote = $('allow-remote')
  try {
    const saved = await browser.storage.local.get('allowRemoteImages')
    allowRemote.checked = Boolean(saved?.allowRemoteImages)
  } catch (error) {
    /* 忽略 */
  }

  $('save').addEventListener('click', async () => {
    const next = {}
    for (const row of container.querySelectorAll('.account')) {
      const id = row.dataset.accountId
      const label = row.querySelector('[data-role="label"]').value.trim().slice(0, 10)
      const color = row.querySelector('[data-role="color"]').value
      const who = row.querySelector('.email').textContent
      if (!label) continue
      next[id] = { label, color, accountLabel: who }
    }
    await browser.storage.local.set({
      badges: next,
      allowRemoteImages: allowRemote.checked,
      openSpaceOnStartup: openSpace.checked
    })
    $('status').textContent = `已保存 ${Object.keys(next).length} 个账号徽标`
    setTimeout(() => {
      $('status').textContent = ''
    }, 2500)
  })
}

void main()

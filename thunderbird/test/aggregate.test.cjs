/**
 * 聚合逻辑的本地测试（node --test）。
 * 运行：node --test thunderbird/test/aggregate.test.js
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

// aggregate.js 是给扩展页面用的经典脚本（挂到 self 上）。
// 这里用 vm 模拟一个只有 self 的环境，避免测试依赖真实的浏览器。
const source = fs.readFileSync(path.join(__dirname, '..', 'space', 'aggregate.js'), 'utf8')
const sandbox = { self: {} }
vm.createContext(sandbox)
vm.runInContext(source, sandbox, { filename: 'aggregate.js' })
const { buildContacts, emailOf, listContacts, nameOf, parseAddressList } = sandbox.self.WanglaiAggregate

// vm 里造出来的数组原型来自另一个 realm，deepStrictEqual 会因此失败，
// 统一转成本 realm 的数组再比较。
const arr = (value) => Array.from(value)

const SELF = new Set(['me@a.test', 'me@b.test'])

function msg(id, date, from, extra = {}) {
  return {
    id,
    date: new Date(date),
    author: from,
    recipients: extra.recipients ?? [],
    ccList: extra.cc ?? [],
    read: extra.read ?? true,
    subject: extra.subject ?? `s${id}`
  }
}

test('邮箱与显示名解析', () => {
  assert.equal(emailOf('Alice <Alice@Corp.TEST>'), 'alice@corp.test')
  assert.equal(emailOf('bob@shop.test'), 'bob@shop.test')
  assert.equal(nameOf('Alice <alice@corp.test>'), 'Alice')
  assert.equal(nameOf('bob@shop.test'), 'bob@shop.test')
  assert.deepEqual(arr(parseAddressList(['A <a@x.test>', 'b@y.test', 'A <a@x.test>'])), ['a@x.test', 'b@y.test'])
})

test('收到的邮件只按发件人建立联系人，共同收件人不算', () => {
  const folders = [
    {
      type: 'inbox',
      messages: [
        msg(1, '2026-11-01T10:00:00Z', 'Alice <alice@corp.test>', {
          recipients: ['me@a.test', 'bob@other.test'],
          cc: ['carol@cc.test'],
          read: false
        })
      ]
    }
  ]
  const contacts = buildContacts(folders, SELF)
  assert.deepEqual(arr(contacts.keys()), ['alice@corp.test'])
  const alice = contacts.get('alice@corp.test')
  assert.equal(alice.unread, 1)
  assert.equal(alice.name, 'Alice')
})

test('自己发出的邮件按收件人/抄送建立联系人，自己被排除', () => {
  const folders = [
    {
      type: 'sent',
      messages: [
        msg(2, '2026-11-02T10:00:00Z', 'Me <me@a.test>', {
          recipients: ['bob@shop.test', 'me@b.test'],
          cc: ['carol@cc.test']
        })
      ]
    }
  ]
  const contacts = buildContacts(folders, SELF)
  assert.deepEqual(arr(contacts.keys()).sort(), ['bob@shop.test', 'carol@cc.test'])
  assert.equal(contacts.get('bob@shop.test').unread, 0)
})

test('不区分账号：同一地址在多账号出现只算一个人，时间取最新', () => {
  const folders = [
    { type: 'inbox', messages: [msg(3, '2026-11-01T10:00:00Z', 'Alice <alice@corp.test>')] },
    { type: 'inbox', messages: [msg(4, '2026-11-05T10:00:00Z', 'Alice <alice@corp.test>', { read: false })] },
    { type: 'sent', messages: [msg(5, '2026-11-03T10:00:00Z', 'me@a.test', { recipients: ['alice@corp.test'] })] }
  ]
  const contacts = buildContacts(folders, SELF)
  assert.equal(contacts.size, 1)
  const alice = contacts.get('alice@corp.test')
  assert.equal(alice.messages.length, 3)
  assert.equal(alice.unread, 1)
  assert.equal(alice.lastAt, new Date('2026-11-05T10:00:00Z').getTime())
  assert.deepEqual(arr(listContacts(contacts, '').map((c) => c.email)), ['alice@corp.test'])
})

test('垃圾文件夹里的往来也进同一个联系人，并被标注为 junk', () => {
  const folders = [
    { type: 'junk', messages: [msg(6, '2026-11-04T10:00:00Z', 'Spammer <spam@junk.test>')] }
  ]
  const contacts = buildContacts(folders, SELF)
  assert.equal(contacts.get('spam@junk.test').messages[0].folderType, 'junk')
})

test('联系人按最近邮件倒序，关键词过滤生效', () => {
  const folders = [
    { type: 'inbox', messages: [msg(7, '2026-11-01T10:00:00Z', 'Old <old@corp.test>')] },
    { type: 'inbox', messages: [msg(8, '2026-11-09T10:00:00Z', 'New <new@corp.test>')] }
  ]
  const contacts = buildContacts(folders, SELF)
  assert.deepEqual(arr(listContacts(contacts, '').map((c) => c.email)), ['new@corp.test', 'old@corp.test'])
  assert.deepEqual(arr(listContacts(contacts, 'old').map((c) => c.email)), ['old@corp.test'])
})

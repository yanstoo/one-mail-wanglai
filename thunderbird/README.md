# 往来视图 · Thunderbird 扩展（原型）

把 Thunderbird 的邮件按「往来联系人」重新组织成三栏；**读信、写信、回复、标记已读仍然全部由 Thunderbird 完成**，扩展只负责聚合与布局。

## 一、调研结论（能力边界）

| 需求 | Thunderbird 能力 | 结论 |
| --- | --- | --- |
| 左侧菜单加一个视图 | `spaces.create(name, tabProperties, [buttonProperties])`（TB 114+） | ✅ 原生支持，按钮直接出现在最左侧空间栏 |
| 视图里是自定义页面 | `tabProperties` 可传扩展页面 URL（字符串）或 `SpaceTabProperties` | ✅ 页面占满内容区，可自由做三栏布局 |
| 列出账号与文件夹 | `browser.accounts.list(true)` → `rootFolder.subFolders[].type`（`inbox` / `sent` / `junk` …） | ✅ |
| 按发件人/时间检索 | `browser.messages.query({ folderId, includeSubFolders, messagesPerPage, author, fromDate, unread … })` | ✅ 支持 `author`、`fromDate`、`unread`、`body`、`fullText` 等 |
| 读正文 | `browser.messages.getFull(id, { decodeContent: true })` → MIME 树，正文在 `text/plain` / `text/html` 的 `part.body` | ✅ 需要 `messagesRead` |
| 在原生界面看信 | `browser.messageDisplay.open({ messageId })` | ✅ 开在 Thunderbird 标签页（原生阅读器） |
| 回复 / 回复全部 / 转发 | `browser.compose.beginReply(id, 'replyToSender' \| 'replyToAll')`、`beginForward(id)` | ✅ 直接弹原生写信窗口 |
| 标记已读 | `browser.messages.update(id, { read: true })` | ✅ 需要 `messagesUpdate` |
| 新邮件实时更新 | `browser.messages.onNewMailReceived` | ✅ |

**做不到的一件事**：把 Thunderbird **原生阅读器**嵌进自定义页面。扩展页面里没有可嵌入的原生控件，所以右栏只有两种选择：

1. **自渲染**（本原型采用）：`getFull` 取 MIME，正文放进 `sandbox` iframe 显示，避免邮件 HTML 执行脚本；
2. **交回原生**：点一下用 `messageDisplay.open` 在标签页打开（扩展里也保留了这个按钮）。

## 二、原型做了什么

```
thunderbird/
├── manifest.json        # MV3，权限：accountsRead / messagesRead / messagesUpdate / compose / storage
├── background.js        # 注册「往来」空间（TB 114+）
├── space/
│   ├── index.html       # 三栏骨架：联系人 / 时间线 / 正文
│   ├── style.css        # 浅色 + 深色（跟随系统）
│   └── app.js           # 聚合、渲染、动作
└── icons/icon.svg
```

交互与 OneMail 桌面版一致：

- 左栏：一行人一个邮箱地址，按最近邮件排序，未读角标
- 中栏：该联系人的全部邮件，按天分隔、聊天式气泡；未读加粗
- 右栏：主题 / 发件人 / 收件人 / 抄送 / 时间 + 正文 + 操作按钮
- 动作：回复、回复全部、转发、标记已读/未读、在标签页打开、「全部已读」
- 新邮件到达后自动重扫

**往来口径**（与桌面版相同）：收到的邮件取发件人；自己发出的邮件取收件人 / 抄送；自己的地址排除。

## 三、没有数据时怎么查

页面右上角有「诊断」，点开能看到：

```
账号数：2
账号 me@example.com：12 个文件夹
  INBOX（inbox）：500 封
  Sent（sent）：231 封
  ! Archives 读取失败：...
合计扫描 731 封 / 12 个文件夹，得到 84 位联系人
```

对照排查：

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `账号数：0` | 没拿到 `accountsRead` 权限，或 API 不可用 | about:addons 里检查扩展权限 |
| 文件夹数为 0 | `accounts.list(true)` 没返回 `rootFolder.subFolders` | 在扩展页面控制台执行 `await browser.accounts.list(true)` 看结构 |
| 每个文件夹都显示 `读取失败` | Thunderbird 版本过旧，`messages.list/query` 参数不兼容 | 需要 TB 115+；把报错发我 |
| 有邮件但 `0 位联系人` | 所有邮件都被判为「自己发的/自己收的」 | 检查扩展页控制台里 `state.self`（诊断里没有时执行 `browser.accounts.list(true)[0].identities`） |

原型对每个文件夹会依次尝试两种取信 API（`messages.list(id)` / `messages.query({folderId: id})`），
并对文件夹 id 做两套候选：`folder.id`，以及旧版需要的 `${accountId}://${folder.path}`。

若所有文件夹都读不到（例如 `folder.id` 为空、id 格式不匹配），会**自动降级为全局查询**：
`messages.query({})` 取全部邮件，再用每封邮件自带的 `folder` 对象分组，完全不依赖文件夹 id（首扫会慢一些）。

文件夹用途用 `folder.type` 与 `folder.specialUse`（`\\Sent`、`\\Junk`、`\\Trash`、`\\Drafts`）双重判断，
所以旧版 API 没有 `type` 字段时也能正确区分「已发送」与「已删除」。

## 四、安装（临时加载）

1. Thunderbird → 地址栏输入 `about:debugging#/runtime/this-firefox`
2. 「临时载入附加组件」→ 选择 `thunderbird/manifest.json`
3. 左侧空间栏会出现「往来」按钮（图标是信封 + 双向箭头）

> 临时加载在重启后失效；要常驻需打包签名（见下）。

## 五、打包

```bash
cd /work/one-mail/thunderbird
zip -r ../dist/wanglai-thunderbird-0.1.0.xpi . -x '*.DS_Store'
```

未签名的 `.xpi` 在正式版 Thunderbird 里只能通过 `xpinstall.signatures.required = false`（Beta/ESR 可关）或走 [addons.thunderbird.net](https://addons.thunderbird.net) 签名后安装。

## 六、已知限制（原型阶段）

1. **首屏会扫邮件**：每个账号的收件箱 + 已发送，各取最近 `MAX_PER_FOLDER = 500` 封（`space/app.js`）。账号多、邮件多时需要几秒。
2. **不落盘索引**：数据只在内存里，关闭视图后重开重新扫描。后续可加 IndexedDB 增量缓存 + `fromDate` 只拉新邮件。
3. **附件**：只显示文件名与大小（`MessageHeader` 自带），不支持在右栏下载；下载走原生阅读器。
4. **垃圾邮件**：原型只扫 `inbox` 与 `sent`，未做「普通/垃圾」分组（`folder.type` 里 `junk` 可直接加）。
5. **搜索**：只有本地联系人过滤，没有正文全文检索（API 有 `fullText`，可后续接）。
6. **正文渲染**：`sandbox` iframe 不执行脚本、不同源；不解析 `cid:` 内嵌图片（会显示占位）。
7. **权限**：不申请 `messagesDelete` / `messagesMove`，原型不做删除与移动。

## 七、如果要做成正式版

- 用 IndexedDB 存联系人索引，`fromDate` 增量更新，`onNewMailReceived` 只补新增
- 垃圾邮件分组（`folder.type === 'junk'`）、徽标、备注名（`storage.local`）
- 正文内嵌图片：把 `cid:` 替换为 `messages.getAttachmentFile` 的 blob URL
- 收起时保持后台扫描（`messages.onNewMailReceived` 已可用）

## 隐藏顶部地址栏

空间栏里的标签页顶部地址栏是 Thunderbird 自己的界面，`spaces.create` 的 `tabProperties`
只接受 `url` / `cookieStoreId` / `linkHandler`，扩展**没有 API** 能隐藏它。两种做法：

### 1. 用独立窗口（推荐，扩展自带）

顶栏点「独立窗口」，会打开一个 popup 窗口：**没有地址栏、没有标签栏**，只有三层界面。
缺点：独立于主窗口，不在标签页里。

### 2. 用 userChrome.css 抹掉标签页地址栏（保留标签页形态）

1. Thunderbird → 设置 → 通用 → 底部「配置编辑器」，把
   `toolkit.legacyUserProfileCustomizations.stylesheets` 设为 `true`
2. 打开配置文件夹（帮助 → 更多故障排除信息 → 打开文件夹），新建 `chrome/userChrome.css`
3. 写入：

```css
/* 隐藏内容标签页顶部的地址栏（保留标签栏） */
#navigation-toolbox { display: none !important; }
```

4. 重启 Thunderbird

注意：这是全局样式，所有内容标签页的地址栏都会隐藏。

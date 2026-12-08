# 踩坑记录 / Field notes

这个插件开发过程中真正卡住过的地方。每条都记下**现象 → 根因 → 结论**，方便以后改
DSH 插件的人少走弯路。

环境：Windows 10/11 桌面版 DSH `0.2.2-rc.5`，profile 为 `desktop`。

---

## 1. 插件目录被「杀掉进程树」的批处理误删

**现象**：写好的 `index.js` / `client.js` 全部消失，目录还在，回收站里也没有。

**根因**：为了重启 DSH 写了一个 `taskkill /IM "DeepSeek Harness.exe" /T /F` 的批处理。
`/T` 会连整个进程树一起杀——而批处理往往是在 DSH 自己的终端里跑的，于是**它把自己
所在的进程树也杀了**，中断的写入操作留下了残缺目录。

**结论**：

- 不要在 DSH 内部运行会杀掉自身进程树的命令。
- 要重启，用按路径过滤再 Kill 的方式，比 `taskkill /T` 可控：

```powershell
Get-Process | Where-Object { $_.Path -like 'D:\AI\*' } | ForEach-Object { try { $_.Kill() } catch {} }
Start-Sleep -Seconds 3
Start-Process -FilePath 'D:\AI\DeepSeek Harness.exe'
```

---

## 2. 浏览器半改了不生效：宿主半必须重启，浏览器半才是热更新

**现象**：改了 `index.js`，重新启用插件、甚至重装 bundle，行为都没变，一直是旧代码。

**根因**：DSH 的 Loader **按包名缓存已导入的 Host 模块**。禁用/启用插件、删除再安装，
都不会重新读 `index.js`；连改 `manifest.main` 指向新文件名也无效。

**结论**：

| 改了什么 | 怎么让它生效 |
|---|---|
| `lib/index.js`（宿主半） | **必须重启 DSH** |
| `client.js`（浏览器半） | `client-modules` 按文件 mtime/size 生成 revision，**自动推进已打开的页面** |
| `package.json` / `cordis.patch.yml` | 重新启用插件，或重启 |

验证「当前跑的是哪个版本」不要看文件 mtime，要看**行为差异**，例如故意改一个返回值或
错误文案，然后触发一次。

---

## 3. `/plugins/...` 路由对本地探测一律 404，别拿它判断插件有没有被加载

**现象**：用 `Invoke-WebRequest` 去探
`http://127.0.0.1:<port>/plugins/??<pkg>/client.js&rev=x`，**连官方内置包都 404**，
一度误判成「插件没被加载」。

**根因**：`client-modules` 把 bundle 的 URL 注册进内部 `responses` 表，键是**带 `rev`
的完整 pathname+search**。而 `rev` 是内容哈希，你猜不出来。探错组合 → 404。

**结论**：判断插件是否加载，要看**页面里真实发生了什么**（菜单项有没有出现、控制台有没有
报错），而不是靠本地 HTTP 探测。这个 404 不代表插件有问题。

---

## 4. `dsh.client.inject` 里不能写浏览器端的模块表叶子

**现象**：把 `@deepseek-ai/dsh-client-ui-primitives` 写进 `dsh.client.inject` 会导致
client 半整体应用失败。

**根因**：这些包**磁盘上根本不存在**。它们由 Vite shell 打包进
`dist/assets/index-*.js`，是浏览器端 module table 的叶子节点。

在磁盘上找不到的（只能 `require` 到，不能写进 `inject`）：

```
react, react/jsx-runtime, react-dom, react-dom/client, zod,
@tanstack/react-virtual,
@deepseek-ai/dsh-client-store,
@deepseek-ai/dsh-client-ui-slots,
@deepseek-ai/dsh-client-ui-primitives,
@deepseek-ai/dsh-client-ui-dockkit
```

能写进 `inject` 的是**真实存在于 `node_modules/@deepseek-ai/` 下、且声明了
`dsh.client.platform === "web"` 的包**，例如 `dsh-client-locale`、`dsh-client-ui-layout`、
`dsh-client-ui-renderer`、`dsh-client-ui-sidebar`、`dsh-client-ui-workspace`。

**结论**：`inject` 里只写真正的 host-side 包；组件从 `require()` 拿。

---

## 5. 菜单项在「归档会话」下面：`order` 的真实取值

**现象**：照着别人的 README 用 `order: 410`，结果菜单项跑到了「复制 Session ID」上面。

**根因**：原生菜单的注册顺序（`dsh-client-ui-workspace` 里 `registerSessionMenus`）：

```js
register('pin',     100)  // 置顶会话
register('rename',  200)  // 重命名
register('fork',    300)  // 分叉会话
register('id',      450)  // 复制 Session ID   (separatorBefore)
register('archive', 600)  // 归档会话          (separatorBefore, afterContent)
```

**所以 410 会插在 fork(300) 和 id(450) 之间，不是归档下面。**

**结论**：想要排在所有原生项之后，用 **`order: 650`**。别信旧文档里的 400/410。

---

## 6. 菜单行是「结构化菜单」和「legacy React 列表」两套机制

侧栏 `⋯` 菜单由 `contextMenus.register({ target: 'session' })` 提供的结构化菜单项组成，
但 `registerSessionMenus` 注册了 5 个原生项之后**没有再输出任何 React 菜单行**。

所以自定义 React 菜单行必须自己注册到 `sidebar.workspaces.session.menu.item`：

```js
ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({
  name: 'sidebar.workspaces.session.menu.item',
  id: 'delete-session',
  order: 650,
  locale: NS,
  inject: () => ({ deleteStore }),
}, DeleteMenuItem))
```

`useMenuOpenState` 由宿主通过 hooks 注入：

```js
// 宿主侧
children: { 'sidebar.workspaces.session.menu.item': { kind: 'list', scope: 'root',
  inject: { hooks: { menuOpenState: menuOpenStateFactory } } } }
// 组件侧拿到的是 prop useMenuOpenState
```

`menuOpenStateFactory = (_standard, state) => () => state`，返回 `[开, 关闭函数]`。
**可选**，没有就先关弹窗后关菜单也一样能工作——注意不要在渲染里条件调用 hook 造成
hook 顺序问题，声明式地处理：

```js
const openState = typeof useMenuOpenState === 'function' ? useMenuOpenState() : null
```

---

## 7. `shell.overlay` 是 `kind: 'list'`，可以叠加；`sidebar.workspaces` 是 `single`

弹窗**不要**注册进 `sidebar.workspaces`（它是 `single`，只渲染一个，而且
`WorkspaceContent` 根本没有 `renderSlot('sidebar.workspaces')` 的调用点）。
正确位置是 `shell.overlay`：

```js
ctx.slots.inject('shell.overlay', () => ctx.slots.register({
  name: 'shell.overlay', id: 'session-delete-dialog', locale: NS,
  inject: () => ({ deleteStore, refreshList }),
}, DeleteDialog))
```

---

## 8. 删了文件但侧栏不刷新：要自己发 `api-session/removed`

**现象**：文件确实删掉了，但侧栏那一行还在；再点一次删除才报「会话不存在」；重启后
才消失。

**根因**：宿主的正常链路是

```
会话被 dispose → 宿主自动 emit('api-session/removed', id) → 前端 handleSessionRemoved 移除该行
```

但这个插件是**直接删文件**，绕过了 `session/disposed`，那条约等于永远不会发出。

**结论**：删完自己补一条：

```js
ctx.emit('api-session/removed', id)
```

客户端再补一次兜底刷新：

```js
// ctx 需要注入 'sessions'
const pending = ctx.sessions.refresh()      // 对应 ClientSessions.refreshList()
if (pending && typeof pending.catch === 'function') pending.catch(() => {})
```

---

## 9. `/plugins` 路由不受登录态保护：必须自带标记头

**根因**：`/plugins/<pkg>/api/...` 是 `webServer.register({ kind:'exact', handler })`
注册的裸 HTTP 路由，**不经 shell 的会话鉴权**。任何本地页面都能 POST。

**做法**：要求一个自定义标记头 + Origin 同源校验。

```js
function requireOwnPage(req) {
  if (req.headers?.[MARKER_HEADER] !== '1') throw new Error('缺少插件请求标记')
  const origin = req.headers.origin
  if (!origin || origin === 'null') return
  if (new URL(origin).host !== req.headers.host) throw new Error('已拒绝跨站请求')
}
```

跨站页面设不了自定义头（会先触发预检，而服务端不应答预检）。

**注意**：handler 模式拿到的是 Node 的 `IncomingMessage`，`req.headers` 键名**全小写**，
所以 `MARKER_HEADER` 要写成 `'x-dsh-session-delete'`。

---

## 10. 前端漏发标记头 → 弹窗报「缺少插件请求标记」

**现象**：弹窗打开正常，但立刻红字报错 `无法生成删除计划：缺少插件请求标记`。

**根因**：宿主侧实现了 `requireOwnPage`，客户端 `fetch` 只写了
`headers: { 'content-type': 'application/json' }`，**忘了带标记头**。

**结论**：宿主和浏览器两半的安全约定必须同时改。改完症状从「红字报错」变成正常流程。

---

## 11. 会话 id 有两种形态，正则必须都收

真实环境里同时存在：

```
session-3372b564-4f86-446d-a4b6-cf6a625d6d61   ← 老形态，带 session- 前缀
0526ac23-c297-4e07-a34f-714b78fa39ba           ← 新形态，裸 UUID
```

只写 `^session-` 会把新会话判为非法 id（有个第三方插件就有这个 bug）。
本插件的正则：

```js
const SESSION_ID = /^(?:session-[A-Za-z0-9-]+|[A-Za-z0-9-]{8,})$/u
```

---

## 12. 别手写 zstd 解码来读会话日志

**根因**：会话日志是**一组独立的 zstd frame 拼接**而成的。扫 magic byte 会在压缩载荷
里误命中。

**结论**：要读日志内容，用 `ctx.sessionPersistence.open(id, 'read')` 或
`ctx.sessionPersistence.list()`，让后端自己解码。本插件只删文件，不读内容，所以避开了
这个坑；但定位目录时仍优先用 `list()`（它会跳过头部坏掉的日志），`stat()` 作为兜底。

---

## 13. `app.asar` 里的包用普通工具读不到

Node/Electron 能读 asar，普通 `ls` / `grep` / `rg` 不行。要翻源码：

```powershell
$env:ELECTRON_RUN_AS_NODE='1'
& 'D:\AI\DeepSeek Harness.exe' your-script.js
```

脚本里可以直接 `require('fs')` 读
`D:\AI\resources\app.asar\dsh\node_modules\@deepseek-ai\...`。

---

## 14. Windows 上删除正在使用的会话可能失败

**根因**：DSH 仍在往那个目录写日志，Windows 的文件句柄不允许删除。

**做法**：删除前先归档并停止活动：

```js
await ctx.workspaceRegistry.archiveSession(id, { stopActivity: true })
```

即便如此，如果当前回合还没结束，仍可能失败——等回合结束后重试。

---

## 15. 设计 token 只有一小撮是真的

`--dsw-alias-*` 实际存在的（在 `index-Ciz7DZxv.js` 里能搜到的）只有：

```
--dsw-alias-label-primary          --dsw-alias-label-primary-inverted
--dsw-alias-label-tertiary         --dsw-alias-state-business-primary
--dsw-alias-state-error-primary    --dsw-alias-state-error-secondary
--dsw-alias-state-success-primary  --dsw-alias-state-success-secondary
--dsw-alias-state-warn-primary     --dsw-alias-state-warn-secondary
```

**没有** `--dsw-alias-bg-base`、`--dsw-alias-label-secondary`、`--dsw-alias-border-l1`、
`--dsw-alias-bg-layer-2` 等等（第三方插件文档里出现过，是错的）。

**结论**：写样式时只用上面这 10 个；其余用 `currentColor` 或继承，别硬写不存在的 token。

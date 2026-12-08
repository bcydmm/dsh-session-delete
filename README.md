# dsh-session-delete

**在 DeepSeek Harness 的会话「⋯」菜单里加一行「永久删除会话…」，把 DSH 自己不肯删的东西删掉。**

DSH 只有 **归档会话**——它把会话从列表里收起，日志仍然留在磁盘上。这个插件补上真正的删除：
会话日志目录、归档/置顶标记、投影缓存，一次清干净。

> ⚠️ **删除不可恢复。** 确认框会先把要删的目录和体积摊开给你看，勾选「我已知晓」之后
> 删除按钮才可点。请先拿一个不需要的会话试。

---

## 特性

- **就在菜单里**：注册在 `sidebar.workspaces.session.menu.item`，`order: 650`，排在所有原生项
  （复制 Session ID / 归档会话）之后。
- **删前先看清单**：弹窗列出将被删除的会话日志目录与总大小，不做黑箱操作。
- **宿主端独立校验**：浏览器只提交「会话 id + 确认标记」，删除计划由宿主机重新推导，
  前端改不了删除范围。
- **两种会话 id 都认**：`session-<uuid>` 与裸 `<uuid>`。
- **删完立即消失**：宿主主动 `emit('api-session/removed')`，前端再兜底刷新一次列表，
  不需要重启。
- **三个入口**：菜单、斜杠命令、Agent 工具，共用同一套删除逻辑。

---

## 安装

插件是一个标准 DSH bundle 包，`cordis.patch.yml` 已随包提供：

```yaml
- insert:
    - id: session-delete
      name: dsh-session-delete
```

### 方式一：插件管理器

把本目录的**绝对路径**作为安装目标（宿主会读该目录的 `package.json`），安装后自动加入
profile 的 `dsh.profile.bundles` 并启用。

### 方式二：手工链接

```powershell
git clone https://github.com/bcydmm/dsh-session-delete.git
mklink /J "%USERPROFILE%\.dsh\profiles\desktop\node_modules\dsh-session-delete" "%CD%\dsh-session-delete"
```

再把上面的 `- insert:` 块加进 `%USERPROFILE%\.dsh\profiles\desktop\cordis.patch.yml` 末尾，
重启 DSH。

**生效时机**：宿主半（`index.js`）改动**必须重启 DSH**；浏览器半（`client.js`）由
`client-modules` 的 HMR 自动推进已打开的页面。

---

## 使用

### 侧栏菜单（推荐）

右键任意会话 → **⋯** → **「永久删除会话…」** → 看清单 → 勾选「我已知晓：删除后无法恢复」
→ **「永久删除」**。

### 斜杠命令

```
/delete-session <会话 ID>
```

会话 ID 从侧栏菜单的 **复制 Session ID** 取得。

### Agent 工具

```
session_delete({ sessionId: "<会话 ID>" })
```

---

## 删除会清掉什么

| 删除项 | 位置 |
|---|---|
| 完整会话日志目录（含所有格式代际与写锁） | `<DSH_HOME>/sessions/<项目>/<会话id>/` |
| 归档标记 | `workspaceRegistry.unarchiveSession` |
| 置顶标记 | `workspaceRegistry.unpinSession` |
| 投影缓存 | `<DSH_HOME>/storages/session_projcache/sessions/<id>.json` |

## 不会碰什么

- 共享附件库（内容寻址、跨会话去重）
- 你在工作目录里写出的文件
- 从该会话分叉出的其他会话（fork 各自保留副本）
- 系统临时目录里的工具溢出文件

---

## 安全边界（全部在宿主端强制）

- **会话 id 只当单个路径段**校验，任何请求值都不会被拼进路径。
- **删除计划在宿主端重新推导**，浏览器提交的路径列表不被信任（本来也不接收）。
- **`/plugins` 路由不受登录态保护**，所以两个写接口要求自定义标记头
  `x-dsh-session-delete: 1` 并校验 Origin 同源，跨站页面无法借你的浏览器触发删除。
- **正在使用的会话先归档并停止活动**再删，避免边删边写。

---

## 已知限制

- 文件仍被写入句柄占用时会删除失败（Windows），等当前回合结束后重试。
- 删除父会话不会连带删除子 agent 会话的日志。
- 假定使用 DSH 自带的 JSONL 持久化后端。
- 仅验证过 DSH `0.2.2-rc.5`（desktop profile）。

---

## 兼容性

| DSH 版本 | 状态 |
|---|---|
| `0.2.2-rc.5` | 已实测 |

依赖的槽位：`sidebar.workspaces.session.menu.item`、`shell.overlay`。
升级 DSH 后如果菜单项消失，先核对这两个槽位的契约是否仍然存在。

---

## 开发

```text
dsh-session-delete/
├── package.json          # 包清单：dsh.bundle.patch + dsh.client
├── cordis.patch.yml      # profile 里挂载本插件的 bundle 层
├── index.js              # 宿主半：两个 HTTP 接口 + 删除计划与执行
├── client.js             # 浏览器半：菜单项 + 确认对话框（手写 loader bundle）
├── locale/{zh,en}.json   # 插件页标题与描述
├── icon.svg
├── docs/PITFALLS.md      # ⭐ 开发踩坑记录，改插件前先读
├── README.md
└── LICENSE
```

两个半都不需要构建步骤：宿主半是普通 ESM，浏览器半是手写的
`window.__ModuleLoader__` bundle。

**踩过的坑全部记录在 [docs/PITFALLS.md](docs/PITFALLS.md)**，包括：

1. 批处理杀进程树把自己删了
2. 宿主半必须重启、浏览器半热更新
3. `/plugins` 探测一律 404 不代表没加载
4. `dsh.client.inject` 不能写浏览器端模块表叶子
5. 菜单 `order` 的真实取值（不是 410）
6. 菜单行要自己注册到 `session.menu.item`
7. 弹窗要放 `shell.overlay` 不是 `sidebar.workspaces`
8. 删完要自己发 `api-session/removed`
9. `/plugins` 裸接口必须自带标记头
10. 前端忘发标记头 → 弹窗报错
11. 会话 id 有两种形态
12. 别手写 zstd 解码
13. `app.asar` 用普通工具读不到
14. Windows 文件占用导致删除失败
15. 设计 token 只有一小撮是真的

---

## 许可

[MIT](LICENSE)

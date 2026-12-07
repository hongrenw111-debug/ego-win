# PROJECT: ego-win

Windows host for the ego lite browser harness. Implements `globalThis.ego`, the
native binding layer Ego Lite injects into its Node sandbox, over the Chrome
DevTools Protocol, so the upstream SDK runs unmodified on Windows.

## 当前状态

- [x] Native binding layer: task spaces, tabs, snapshot, cursor, version, profiles
- [x] CLI entry (`bin/ego-browser.mjs`) and upstream-compatible E2E entry
- [x] Headless by default; `EGO_WIN_HEADED=1` opts into a visible window
- [x] Unit tests for the snapshot renderer, page tree, task-space registry, bindings, host identity
- [x] Snapshot rebuilt from the DOM: real nesting, frame content (same process and
      cross process), href locators, per-frame ref identity
- [x] Upstream real-browser suite: 68 of 69 case rows pass; one case,
      "Page keyboard interface", fails on the clipboard paste step
- [x] Skill and command shim installed as `ego-win`, alongside the existing
      `ego-browser` skill rather than over it
- [ ] Clipboard paste: this browser configuration cannot read the system
      clipboard, so `page.keyboard.paste` inserts nothing (see 避坑记录)
- [x] Login durability: spaces share the browser profile, so a persistent cookie
      set in one space survives a browser restart and is visible to later spaces
- [x] Combination suite (`npm run combo`): 16 scenarios where two features meet,
      each in its own space, reporting pass or fail with a reason
- [x] Credentials: a per-host store encrypted with Windows DPAPI, read by
      scripts through `credential(host)`, for sites where automating the login
      form is acceptable
- [x] Public release hygiene gate (`npm run check:hygiene`) and consolidated
      Windows pitfalls reference (`docs/windows-pitfalls.md`)

## 架构契约

Two halves, one seam. `docs/architecture.md` holds the full description.

- Upstream SDK is vendored byte-identical at `citrolabs/ego-lite@4cf7935`
  (`vendor/sdk/index.js`). Never hand-edit it.
- This port owns only: task spaces as attributed tab sets in a shared profile,
  tab listing scoped to the selected space, the accessibility snapshot, the
  in-page cursor, DPAPI credentials, and browser lifecycle.
- The SDK's `NativeOperationGate` serializes native calls, so one selected-space
  cursor and one CDP socket per process is correct.
- Task-space registry lives at `%LOCALAPPDATA%\ego-win\state\task-spaces.json`
  (or `state/port-<port>/task-spaces.json` when `EGO_WIN_PORT` or `--connect`
  is set), keyed to the CDP endpoint, loaded lazily (the upstream E2E harness
  redirects `EGO_BROWSER_STATE_DIR` from inside the script it runs), and
  re-read from disk on read operations so concurrent processes observe
  `handOff`, `complete`, `close`, and newly created spaces/tabs immediately.
- Cold-start `ensureBrowser()` serializes on a port-scoped atomic launch lock.
- In-page cursor overlay is disabled by default in headless mode
  (`EGO_WIN_CURSOR=1` opts in; enabled by default in headed mode unless
  `EGO_WIN_CURSOR=0`) and sets `aria-hidden="true"` on `#__ego_win_overlay`.
- Known boundaries:
  - Active-tab tracking is per-space within a single process (CDP has no
    foreground-tab query).
  - Independent parallel agents should use isolated `EGO_WIN_PORT` and
    `EGO_WIN_PROFILE_DIR`.
  - Nested multi-level OOPIFs (an OOPIF inside another OOPIF) are not yet
    flattened into top-level snapshots.
  - `listProfiles()` returns `Default` only (CDP cannot switch profiles at
    runtime).

## 验证

- `npm test` runs the unit tests.
- `npm run combo` runs the combination scenarios. It found the `snapshotFast`
  ref-registration defect that the upstream suite could not see, so it earns its
  place as a gate: run it after any change to the binding layer. Two of its cases
  are interaction-wide rather than feature-wide: `every control shape is clickable`
  walks plain, disabled, portalled, hovered, shadow, framed and obscured targets,
  and `pointer, keyboard and dialog interactions` covers double click, drag, wheel,
  typing, multi-select, file input, alert/prompt and ambiguity refusal.
- `npm run e2e` runs the upstream real-browser suite against this port.
- The suite is the gate that matters: it exercises the parts of the harness this
  port does not own, so a green case means the binding layer matches what the SDK
  expects from the native side.

## 避坑记录（Windows 专属，实测）

每一条都对应一次真实的失败，改前先读。

- **git 检出把源文件写成 CRLF，上游构建失败。** `build.mjs` 用
  `/^---\n([\s\S]*?)\n---\n/` 匹配 SKILL.md 的 frontmatter，CRLF 下永远匹配不到，
  报 "needs frontmatter with a version"。解法：`.gitattributes` 强制 `eol=lf`，
  并用 `scripts/build-sdk.mjs` 在构建前统一换行。

- **`spawn("npm")` 在 Windows 找不到命令。** Node 不按 PATHEXT 解析，npm 实际是
  `npm.cmd`；直接 spawn 得到 `ENOENT`，spawn `.cmd` 又得到 `EINVAL`。解法：用
  `process.execPath` 直接跑 `node_modules/npm/bin/npm-cli.js`。

- **SDK 的页面账本按 `process.ppid` 认浏览器实例，跨进程会丢。** 账本里存
  `browser-host:<ppid>`，与当前进程不符就返回空账本。Ego Lite 里 SDK 是浏览器
  宿主的子进程，天然稳定；本移植每次调用都是短命进程，父进程每轮都变，于是
  `task.page("p1")` 跨轮失效、上一轮打印的 ref 也解析不了。解法：把浏览器自身的
  进程 id（`SystemInfo.getProcessInfo`）写进 `process.ppid`，见
  `src/host-identity.mjs`。

- **裸 CDP 的 `Target.createTarget` 会落到默认上下文。** 原版把消息路由到选中
  任务空间内部，本移植转发到浏览器级端点后，同一调用会在用户默认上下文里开标签，
  空间里看不到它。解法：转发前补上 `browserContextId`，见 `sendCDPMessage`。

- **CDP 没有"哪个标签在前台"的查询。** `listTabs` 的 `active` 只能靠跟踪 SDK 自己
  发出的 `Target.activateTarget`。曾出现两个连带缺陷：一是把激活记录按上下文分组，
  而该调用不携带上下文，记录永远落不到空间上；二是 `#activePage` 仍然取列表最后
  一项，无视 `active`，导致快照抓到 about:blank。修好后 `currentTab()` 与快照
  才与 SDK 的寻址一致。

- **handoff 要报 `agentDelegatedToUser`，不是 `user`。** SDK 用这个值区分"用户自建
  空间"和"交给用户控制的空间"，只有后者会捕获接管边界标签。报成 `user` 会让
  `userPage()` 为空。

- **未知 profile 必须报错。** 静默回退到默认 profile 会让调用方拿到错误的身份，
  上游用例直接断言 `Profile not found`。

- **e2e 用例不能单独跑。** 它们在同一个任务空间里顺序累积状态，被过滤跳过的前置
  用例会让后续用例缺空间、缺标签。要验证某一段，用 `EGO_BROWSER_REAL_E2E_ONLY`
  给出从开头到目标为止的连续列表。

- **一轮失败会连锁。** 用例中途失败会留下未关闭的页面，撞上 SDK 的 page budget
  (3/3)，后续用例全部报 "Page budget reached"。看到这个错误先看它前面哪个用例
  真的失败了。整轮跑之前清掉旧的浏览器进程，否则残留的上下文和渲染进程会把系统
  资源耗尽，表现为 `exited with code 3221225794`（进程初始化失败）。

- **Chrome 的完整无障碍树在这里不是树。** `Accessibility.getFullAXTree` 会省略它
  认为不重要的节点，于是 `parentId` 大量悬空，每个节点看起来都是根。层级必须用
  `DOM.getDocument({ pierce: true })` 重建，DOM 才有真实的包含关系并给出
  `contentDocument`，见 `src/page-tree.mjs`。

- **帧的无障碍树是懒计算的。** 对帧的 content document 调
  `getPartialAXTree(fetchRelatives)` 只返回最上面两个节点；必须用
  `Accessibility.getFullAXTree({ frameId })` 整帧查询，再用 `DOM.getFrameOwner`
  把帧映射回它的 iframe 元素。对帧内某个深层节点单独调用也能触发计算，但不能覆盖
  兄弟节点。

- **首行必须是裸 `root`。** SDK 的压缩逻辑找第一行恰好等于 `root` 的行，从那里解析
  并把该子树按深度 0 重排。根节点一旦带名字、ref 或 loc，解析起点就会落到帧的
  `root` 上，于是帧内容整体上浮到顶层。根节点也因此永不参与容器折叠。

- **帧内容不能套用顶层文档的视口过滤。** 帧有自己的布局视口，它的节点不会出现在
  顶层 `DOMSnapshot` 里，按可见集过滤会把整帧内容丢掉。帧内容跟随宿主 iframe 的
  可见性：iframe 被滤掉时它的子树根本不会被访问。

- **跨进程帧（OOPIF）不在页面的帧树里，也不在页面的无障碍树里。** 它在
  `Target.getTargets` 里以 `type: "iframe"` 的目标出现。要 attach 到该目标取它
  自己的 document 与无障碍树，再用页面会话上的 `DOM.getFrameOwner(frameId)` 找到
  宿主 iframe 元素挂上去。小心互相引用导致的无限递归，帧遍历需要访问集。

- **任务空间曾经用独立的 browser context，导致登录态不落盘。** Chrome 的
  `Target.createBrowserContext` 是内存上下文，浏览器一重启全部消失，实测「同一个
  空间跨进程保留、重启后归零」。改成空间共用 profile、标签页按归属划分后，带
  `max-age` 的持久 Cookie 跨重启仍在（实测：新空间也读得到）。会话级 Cookie（无
  过期时间）Chrome 本来就不落盘，这与移植无关。

- **按归属认领标签页要排除进程启动前就存在的标签。** 早期实现让「无归属的都归当前
  空间」，结果上一次运行遗留的标签被新空间认领，创建时报
  `new task space expected one default tab, found 2`。现在启动时先记录既有标签，
  永不认领。

- **归属必须对 SDK 立刻可见，落盘慢一步就会丢弹窗（已修）。** SDK 的弹窗路径是：收到
  `Target.targetCreated` → 立刻用 `listTabs()` 回查该标签页（查不到就直接 return，不重试）。
  归属若只走「加锁 + 重读 + 落盘」，回查时还没写完，弹窗就丢了，用例报
  `page.waitForEvent("popup") timed out`。修法：进程内先同步记入
  `#attributedTabs`，落盘异步跟上；`listTabs` 取「持久化 ∪ 进程内记忆」。这条是改精确归属时
  自己引入的回归，被上游 15 个用例抓到（其中 14 个是 page budget 连锁）。

- **按「无归属即认领」归属标签页在并发下必错（已修）。** 两个 ego-win 进程同时跑时，各自
  都会把对方刚开的标签页认领进自己空间，双双报
  `new task space expected one default tab, found 2`。修法：归属改为精确制（
  `Target.createTarget` 的请求 id 对响应拿 targetId；弹窗按 `openerId` 判归属），注册表
  加锁并「持锁重读再写」消除丢更新。修后实测两个进程各自只看到自己的标签页。

- **浏览器重启后按名字恢复空间曾是静默重置（已修）。** 原实现按 CDP endpoint 归属整份注册表，
  浏览器一重启 endpoint 就变，注册表作废、id 从头开始，`taskSpace(name)` 悄悄新建空空间，
  `page("p1")` 是 about:blank。修法：换 endpoint 时保留空间的名字与 id、把 tabTargetIds 清空
  并标 `stale`，恢复时 SDK 会报
  `page label not found: p1. Managed Pages in task space N: none ... create one with await task.newPage()`，
  agent 一眼知道页面没了但空间和登录态还在，`task.newPage()` 即可继续。

- **快照很贵，且必须先想清楚用哪种观察手段。** 实测 HN 首屏 39.7k 字符≈9.9k token（465 个
  ref）；维基百科 full_page 181k 字符≈45k token、12.3 秒。`page.evaluate` 取文本只要 4.1k；
  `snapshotRaw({interactiveOnly:true, includeActionMarks:false, includeStableLocator:false})`
  压到 16.8k。v2 的 `page.snapshot` 没有 interactiveOnly 选项。

- **视口过滤按祖先盒剪枝，会连带删掉屏幕上真实可见的浮层（已修）。** 知乎文章页的登录弹窗挂在
  React portal 里：`.Modal-wrapper` 本身 0×0，它的三层祖先实测 `rect = [0, 18069, 1249, 0]`
  高度为零且在文档底部。旧逻辑「祖先不在视口就丢掉整棵子树」因此把整个弹窗删了——包括那个
  `aria-label="关闭"` 的 button。实测对照：Chrome 自己的 `Accessibility.getFullAXTree` 里
  该按钮 `role=button name=关闭 ignored=false backendDOMNodeId=1724`，DOMSnapshot 里
  `bounds=[1003,107,48,48]` 也在可见集里，只有渲染层把它丢了。快速快照和完整快照都看不到，
  快照里搜 `关闭` 返回空数组，于是 agent 只能退回算坐标点鼠标。
  修法：`visible()` 改成「自身或任一后代在视口就保留」(`hasVisibleDescendant`，带记忆化)，
  但帧内容不参与证明——离屏 iframe 的已加载内容不能反过来让宿主 iframe 显示。
  修复后同一页面快照里出现 `button "关闭" [ref=218] loc=role:button[name="关闭"]`，
  关闭弹窗可以纯语义完成，不再需要坐标。回归防线是两条配对单测：一条断言浮层子节点保留，
  一条断言真正离屏的子树仍然消失，外加上游 4 个 iframe 快照用例。

- **`handOff` 会丢弃本轮全部输出，只留引导语（SDK 有意设计，勿当缺陷「修」）。** 实测顺序：
  `task.handOff()` 之后，`sendCDPMessage`、`listTabs`、`createTab`、`snapshot`、
  `setAgentTaskState` 与 `animationHighlightMouseToPosition` 一律返回
  `EGO_TASK_SPACE_USER_IN_CONTROL`；
  捕获该异常后脚本**继续执行到结束、退出码 0**。但 `cliLog` 走的是缓冲，
  `flushSink` 在硬停止时按注释「Drop every buffered line」把缓冲全丢，只写那段引导语。
  后果：一个完整跑完的脚本，stdout 可能一条结果都没有。所以**组合套件这类靠解析 stdout
  拿结果的 harness 不能在同一轮里调 `handOff`**——接管要单独一轮做，证据走 stderr。

- **4xx/5xx 是否让 `page.goto` 失败，取决于响应体有没有内容，不只取决于状态码。** 实测对照：

  | 响应 | `page.goto` | 页面显示 |
  |---|---|---|
  | 404 + 空 body | 拒绝 `net::ERR_HTTP_RESPONSE_CODE_FAILURE` | Chrome 自己的错误页，`chrome-error://chromewebdata/` |
  | 404 + HTML body | 正常 resolve | 服务端的 404 页，状态码仍是 404 |
  | 500 + 空 body | 同上拒绝 | Chrome 错误页 |
  | 500 + HTML body | 正常 resolve | 服务端的错误页 |

  拒绝时状态码不在错误对象里（`Object.keys(e)` 为空），服务端响应体也拿不到，事后
  `page.info()` 报的是错误页 URL。要拿真实状态走 `page.fetch`，返回
  `{ ok, status, statusText, url, headers, body }`（实测 404/500 的 status 完整保留）；
  它走页面内 `window.fetch`，受 CORS 约束，跨域且无 CORS 头时改用 Node 的 `fetch`。

- **Chrome 155 曾拒绝显式下载目录（Chrome 158+ 已恢复通过）。**
  早期在 Chrome 155 上实测自动化下载时，`Page.setDownloadBehavior` /
  `Browser.setDownloadBehavior` 指定 `downloadPath` 会返回 `canceled`，不指定路径则报
  `completed` 却不落盘。升级到 Chrome 158 后自动化下载用例已实测通过；旧版 Chromium 行为
  留档备查。

  **字节直取替代方案（仍然适用）**：如需绕过浏览器下载流，可用三种 SHA-256 一致的方式取字节：
  同源用 `page.fetch(url, { saveAs })`；跨域公开资源用 Node 的 `fetch`；需要页面登录态的
  跨域资源先 `goto` 该 URL，再在 `evaluate` 里读 `arrayBuffer()` 转 base64 写回。

- **headless 下浏览器读不到系统剪贴板。** `page.keyboard.paste` 依赖浏览器读取
  系统剪贴板，本配置下 `navigator.clipboard.readText()` 与 `writeText()` 都返回
  `NotAllowedError`（按 origin 授权、按 browserContextId 授权、全局授权都试过），
  `Input.dispatchKeyEvent` 带 `commands: ["paste"]` 也插入空内容。纯文本请改用
  `page.keyboard.insertText()`。是否为 headless 独有尚未验证（验证需要开一次有头
  浏览器）。

- **backend node id 是每个渲染进程各自编号的。** 跨进程帧会从 1 重新编号，与页面
  的节点撞号，导致 ref 复用错位、连 loc 都串了。ref 必须按「帧 + backend id」做键，
  并把 frameId 带出来供 SDK 解析。

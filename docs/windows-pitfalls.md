# Windows pitfalls and empirical fixes

Every entry in this reference comes from a measured failure while porting and
hardening `ego-win` against stock Chromium, Node 22, and the unmodified
upstream Ego Lite SDK on Windows.

## Build, launch, and CLI runtime

### 1. Git CRLF checkout breaks the upstream SDK build

- **Symptom:** Running the upstream `build.mjs` on a fresh Windows clone fails
  with `needs frontmatter with a version`.
- **Root cause:** `build.mjs` matches `SKILL.md` frontmatter with the LF-only
  regex `/^---\n([\s\S]*?)\n---\n/`. Default Windows `core.autocrlf` checks out
  `\r\n`, so the regex never matches.
- **Fix:** `.gitattributes` enforces `eol=lf`, and `scripts/build-sdk.mjs`
  normalizes CRLF to LF before invoking the upstream build.

### 2. `spawn("npm")` fails on Windows

- **Symptom:** Calling `child_process.spawn("npm", ...)` throws `ENOENT`, and
  spawning `npm.cmd` directly without a shell throws `EINVAL` on Node 22.
- **Root cause:** Node's `spawn` does not resolve Windows `PATHEXT`, and
  spawning `.cmd` files without `shell: true` is rejected for security.
- **Fix:** Invoke `node_modules/npm/bin/npm-cli.js` directly through
  `process.execPath` (`scripts/build-sdk.mjs` and `scripts/shims/npm.js`).

### 3. Missing `npm.js` shim or `PATH` entry breaks `npm run e2e`

- **Symptom:** The upstream E2E runner fails when invoking `npm` inside
  `scripts/e2e.mjs`.
- **Root cause:** `scripts/shims/npm.cmd` calls `node "%~dp0npm.js" %*`, so
  copying only `npm.cmd` into `.ego-run/bin` fails to find `npm.js`, and
  omitting `.ego-run/bin` from `PATH` prevents the runner from locating the shim
  at all.
- **Fix:** `scripts/e2e.mjs` copies both `npm.cmd` and `npm.js` into
  `.ego-run/bin` and prepends that directory to `PATH` using `path.delimiter`.

### 4. Passing `URL.pathname` to `pathToFileURL()` creates a double drive letter

- **Symptom:** Running `bin/ego-browser-e2e.mjs` without `--sdk-path` fails on
  Windows with `ERR_MODULE_NOT_FOUND` for `file:///C:/C:/.../vendor/sdk/index.js`.
- **Root cause:** On Windows, `new URL("../vendor/sdk/index.js", import.meta.url).pathname`
  starts with `/C:/...`. Passing that POSIX-prefixed path back into
  `pathToFileURL()` prepends the current drive a second time.
- **Fix:** Pass `sdkPath ? pathToFileURL(sdkPath).href : new URL("../vendor/sdk/index.js", import.meta.url).href`
  directly to `import()`.

### 5. `spawn()` errors are synchronous for non-executables and asynchronous for bad `.exe` files

- **Symptom:** A misconfigured `EGO_WIN_CHROME` path either throws an uncaught
  `EFTYPE` error synchronously, crashes Node with an unhandled `EventEmitter`
  `error` event, or stalls `ensureBrowser()` for 25 seconds after an immediate
  `SingletonLock` exit.
- **Root cause:** Windows `libuv` throws synchronously on non-executable file
  extensions (`EFTYPE`), emits async `error` on corrupt `.exe` headers
  (`ENOEXEC`), and Chrome's launcher exits immediately with code 0 when another
  instance already holds the profile `SingletonLock`.
- **Fix:** `src/chrome.mjs` checks `existsSync(override)` before spawning, wraps
  `spawn()` in `try/catch`, and listens to both `child.on("error")` and
  `child.on("exit")` inside the readiness loop to fail fast with the exit code
  and profile directory.

### 6. Invalid `EGO_WIN_WATCHDOG_MS` coerces `setTimeout` to 1 millisecond

- **Symptom:** Setting `EGO_WIN_WATCHDOG_MS` or `EGO_WIN_EXIT_GRACE_MS` to a
  non-numeric or non-positive string terminates healthy CLI runs after 1ms with
  exit code 3.
- **Root cause:** `Number("bad")` produces `NaN`, and Node coerces `NaN` or
  negative `setTimeout` delays to 1ms.
- **Fix:** `bin/ego-browser.mjs` validates both values with
  `Number.isFinite(value) && value > 0` before scheduling timers and removes the
  dead `settled` watchdog branch.

### 7. Invalid port values and ignored `--connect` flags break multi-instance CLI calls

- **Symptom:** Out-of-range ports (`0`, `99999`) or malformed `--connect` values
  produce broken URLs, and `--status` or `--stop` inspects default ports even
  when `--connect` is passed.
- **Root cause:** Regex extraction accepted arbitrary digit sequences and
  `--status`/`--stop` called `defaultPorts()` unconditionally while eagerly
  importing the vendored SDK before exiting.
- **Fix:** `src/paths.mjs`, `src/chrome.mjs`, and `src/cli.mjs` validate ports
  strictly in `1..65535`, parse URL-shaped `--connect` targets with `new URL()`,
  honor `--connect` in `--status` and `--stop`, and defer importing
  `vendor/sdk/index.js` until script execution.

### 8. `install-skill.mjs --name <other>` fails with `ENOENT`

- **Symptom:** Running `node scripts/install-skill.mjs --name custom` throws
  `ENOENT` when reading the source skill directory.
- **Root cause:** The installer read from `skills/<name>` instead of the fixed
  source directory `skills/ego-win`.
- **Fix:** `scripts/install-skill.mjs` always copies from `skills/ego-win`,
  validates `--name`, and defaults `--skills-dir` to `~/.agents/skills`.

## Process identity, state, and concurrency

### 9. SDK page ledger keys on `process.ppid`, which changes every CLI run

- **Symptom:** `task.page("p1")` and refs printed in round 1 cannot be resolved
  in round 2.
- **Root cause:** The upstream SDK stores ledger ownership as
  `browser-host:<ppid>`. Inside macOS Ego Lite the parent is always the browser
  host process; on Windows each CLI invocation has a different shell parent pid.
- **Fix:** `src/host-identity.mjs` queries `SystemInfo.getProcessInfo` over CDP
  and pins the browser process id onto `process.ppid`.

### 10. Separate Chrome browser contexts discard cookies on browser restart

- **Symptom:** Persistent logins survive across CLI runs while the browser stays
  open, then vanish after the browser restarts.
- **Root cause:** `Target.createBrowserContext` creates an ephemeral in-memory
  context in Chromium that is never persisted to disk.
- **Fix:** Task spaces share one on-disk browser profile and isolate tabs by
  exact target attribution (`src/bindings.mjs`). Persistent cookies (`Max-Age`
  or `Expires`) survive restarts; session cookies remain ephemeral by browser
  design.

### 11. Raw CDP `Target.createTarget` bypassed browser-context routing

- **Symptom:** Under the earlier browser-context architecture, raw CDP
  `Target.createTarget` opened pages in the default context where the selected
  task space could not see them.
- **Root cause:** Forwarding raw CDP to the browser endpoint omitted any
  context scoping.
- **Fix:** Superseded by shared-profile tab attribution: `sendCDPMessage` tracks
  `Target.createTarget` request ids and `observeResponse` binds the returned
  `targetId` directly to the selected space.

### 12. Claiming unowned tabs breaks on pre-existing and concurrent tabs

- **Symptom:** Creating a task space fails with
  `new task space expected one default tab, found 2` when leftover tabs exist or
  when two agents run concurrently.
- **Root cause:** Attributing any unowned tab to the active space caused two
  concurrent agents (or stale tabs from an earlier run) to claim each other's
  pages.
- **Fix:** Exact attribution only: match `Target.createTarget` request/response
  ids, attribute popups via `openerId` chains, and serialize registry writes
  under an exclusive lock file with read-modify-write.

### 13. Asynchronous disk writes drop popups in `page.waitForEvent("popup")`

- **Symptom:** `page.waitForEvent("popup")` times out even though Chrome opened
  the popup.
- **Root cause:** On `Target.targetCreated`, the SDK immediately calls
  `listTabs()` in the same turn and discards the popup if the tab is not yet
  listed. Waiting for a locked file write finishes too late.
- **Fix:** `#assignTab` records the tab synchronously in the in-memory
  `#attributedTabs` map and persists asynchronously; `listTabs()` reads the
  union of persisted tabs and `#attributedTabs`.

### 14. Chained popups miss attribution before disk persistence finishes

- **Symptom:** A popup opened immediately by another popup is not attributed to
  the space, and `closeTaskSpace()` can leave in-memory attributed tabs open.
- **Root cause:** `#onTargetCreated` checked only persisted `space.tabTargetIds`
  instead of including `#attributedTabs`, and `closeTaskSpace()` did not iterate
  or clear `#attributedTabs`.
- **Fix:** `#ownedTabIds(space)` unions persisted tabs with `#attributedTabs`
  for `#onTargetCreated`, `#tabsOwnedBy`, and `closeTaskSpace()`, and
  `closeTaskSpace()` deletes the space entry from `#attributedTabs`.

### 15. Concurrent agents on different ports clobber shared state files

- **Symptom:** Running two agents with different `EGO_WIN_PORT` and
  `EGO_WIN_PROFILE_DIR` values marks the other agent's spaces `stale` and
  overwrites `endpoint.json`.
- **Root cause:** Both processes wrote to the same `state/task-spaces.json` and
  `state/endpoint.json`, and `TaskSpaceRegistry` froze its lock path in the
  constructor before `EGO_BROWSER_STATE_DIR` was updated.
- **Fix:** `src/paths.mjs` namespaces `stateDir(port)` under `state/port-<port>/`
  when `EGO_WIN_PORT` or `--connect` is set (preserving `state/` when unset).
  `TaskSpaceRegistry` resolves its file and lock paths per call, deduplicates
  concurrent `#load()` calls, and holds the lock around stale-marking writes.

### 16. Browser restarts silently reset named spaces

- **Symptom:** After a browser restart, `taskSpace(name)` silently created a new
  space id with an empty `about:blank` page instead of telling the caller that
  previous pages were gone.
- **Root cause:** Discarding the entire registry whenever the CDP WebSocket URL
  changed reset `nextId` and erased space names.
- **Fix:** On an endpoint mismatch, `TaskSpaceRegistry` keeps space ids, names,
  and `nextId`, clears `tabTargetIds`, and marks spaces `stale: true` so the SDK
  reports missing pages and lets the caller recover with `task.newPage()`.

### 17. PowerShell DPAPI corrupts non-ASCII passwords and concurrent vault writes drop entries

- **Symptom:** UTF-8 passwords containing non-ASCII characters decode incorrectly
  on non-UTF-8 Windows locales (such as CP936/GBK), and parallel `setSecret()`
  calls lose entries or collide on `${pid}.tmp`.
- **Root cause:** Windows PowerShell 5.1 defaults console stdin/stdout to the
  OEM code page and wraps pipeline output; `src/secrets.mjs` also froze
  `SECRETS_FILE` at import time and wrote without a file lock.
- **Fix:** `src/secrets.mjs` resolves `secretsFile()` dynamically, sets
  `[Console]::InputEncoding`, `[Console]::OutputEncoding`, and `$OutputEncoding`
  to `UTF8Encoding($false)`, writes via `[Console]::Out.Write`, acquires a file
  lock around read-modify-write, uses `${pid}-${randomUUID()}.tmp`, and rejects
  malformed hosts such as `www.` or `://`.

## CDP transport and native binding contract

### 18. Node 22 WHATWG `WebSocket` ignores send callbacks and rejects with `ErrorEvent`

- **Symptom:** Failed `connectCdp()` calls reject with an `ErrorEvent` rather
  than an `Error`, synchronous `socket.send()` failures crash uncaught or leak
  30-second timeout timers, and the second callback argument to `socket.send()`
  is silently ignored.
- **Root cause:** Node 22's built-in `WebSocket` follows the 1-argument WHATWG
  standard, unlike the `ws` npm package.
- **Fix:** `src/transport.mjs` wraps connection errors into `Error` instances,
  wraps `socket.send()` in `try/catch`, removes the ignored callback argument,
  and clears pending timers on synchronous send failure.

### 19. CDP exposes no active-tab query

- **Symptom:** `listTabs()`, `snapshot()`, and cursor highlight targeted the
  wrong tab (often the initial `about:blank` page).
- **Root cause:** CDP has no command that reports the foreground tab, and
  `Target.activateTarget` carries no browser context.
- **Fix:** `WindowsBindings` observes `Target.activateTarget` and foreground
  `Target.createTarget` globally, marks the matching tab `active` in
  `listTabs()`, and targets `#activePage(space)` in `snapshot()`,
  `setAgentTaskState()`, and `animationHighlightMouseToPosition()`.

### 20. Temporary CDP sessions in `snapshot()` and OOPIF walks leak targets

- **Symptom:** Long-running agent sessions accumulate attached CDP sessions on
  every snapshot and every cross-process iframe inspection.
- **Root cause:** `snapshot()` and `#iframeTargetSessions()` called
  `Target.attachToTarget` without calling `Target.detachFromTarget` afterward.
- **Fix:** Both `snapshot()` and `#frameIndexes()` detach every temporary
  session in `finally` blocks via `Target.detachFromTarget`.

### 21. User control must be enforced on raw CDP and cursor bindings

- **Symptom:** After `task.handOff()`, raw CDP calls via `sendCDPMessage()`,
  `setAgentTaskState()`, and `animationHighlightMouseToPosition()` still
  executed, and `closeTaskSpace()` / `completeTaskSpace()` returned
  `EGO_TASK_SPACE_NOT_FOUND` instead of `EGO_TASK_SPACE_NOT_SELECTED` when no
  space was selected.
- **Root cause:** `#controlBlock(space)` was checked in `listTabs()`,
  `createTab()`, and `snapshot()`, but omitted from `sendCDPMessage()` and the
  cursor methods; `closeTaskSpace()` / `completeTaskSpace()` did not check
  `this.#selected === null` first.
- **Fix:** Enforce `#controlBlock(space)` in `sendCDPMessage()` (invoking
  `onSendCDPMessageError` with `EGO_TASK_SPACE_USER_IN_CONTROL`),
  `setAgentTaskState()`, and `animationHighlightMouseToPosition()`, validate
  finite cursor coordinates, and return `EGO_TASK_SPACE_NOT_SELECTED` when
  `#selected === null`.

### 22. Handoff ownership must be `agentDelegatedToUser`, not `user`

- **Symptom:** `task.userPage()` returns empty after `task.handOff()`.
- **Root cause:** The upstream SDK distinguishes a user-created space (`user`)
  from an agent space delegated to the user (`agentDelegatedToUser`) and only
  captures takeover boundary tabs for `agentDelegatedToUser`.
- **Fix:** `handOffTaskSpace()` sets `ownership: "agentDelegatedToUser"` and
  `controlHeldBy: "user"`.

### 23. Unknown profile ids must return `EGO_PROFILE_NOT_FOUND`

- **Symptom:** Passing an invalid profile name to `createTaskSpace()` silently
  used the default profile, failing the upstream profile-selection contract.
- **Root cause:** Accepting any string hid caller misconfiguration.
- **Fix:** `createTaskSpace()` returns `EGO_PROFILE_NOT_FOUND` for any profile
  other than empty string or `Default`.

### 24. `task.handOff()` drops buffered stdout lines on hard stop

- **Symptom:** A script that triggers a user-control block, catches the error,
  and exits 0 emits only the SDK's guidance text with none of its `console.log`
  lines.
- **Root cause:** Intentional upstream SDK behavior: `flushSink` drops buffered
  `cliLog` lines when a user-control hard stop fires.
- **Fix:** Keep handoff scenarios in their own round outside stdout-parsed test
  harnesses and write diagnostics to `process.stderr`.

## Accessibility tree and snapshot rendering

### 25. `Accessibility.getFullAXTree` omits intermediate nodes and leaves dangling `parentId`s

- **Symptom:** Rendering Chrome's raw AX node list flattens elements to the root
  level and loses nesting.
- **Root cause:** Chrome omits nodes it marks uninteresting, breaking `parentId`
  links.
- **Fix:** `src/page-tree.mjs` fetches `DOM.getDocument({ pierce: true })` and
  walks DOM children, shadow roots, and frame documents, attaching indexed AX
  nodes at each step.

### 26. Synthetic `RootWebArea` fallback was unreachable when the document lacked one

- **Symptom:** Pages whose document node had no `RootWebArea` AX entry produced
  top-level nodes without a bare `root` line.
- **Root cause:** `flattenDomTree` checked `out.every(n => n.parentId !== null)`
  before re-parenting `parentId === null` nodes, a contradiction that was always
  false.
- **Fix:** Check `!out.some(n => n.parentId === null && n.role?.value === "RootWebArea")`
  so orphan top-level nodes are anchored under a synthetic `RootWebArea`.

### 27. `buildSnapshotTree` mutated input nodes and scanned refs in O(N^2)

- **Symptom:** Calling `buildSnapshotTree()` twice on the same node array
  duplicated every child, and large pages spent unnecessary time in `refs.find`.
- **Root cause:** `buildTree()` attached `parent.__children` directly to caller
  objects, and `emit()` scanned `refs` linearly for every rendered line.
- **Fix:** Store children in a local `Map` inside `buildTree()`, look up refs by
  direct index `refs[Number(refId) - 1]`, and remove the unused 3rd argument
  previously passed to `visibleBackendNodeIdsInViewport()`.

### 28. First snapshot line must be bare `root`

- **Symptom:** Frame content floats up to the top level of the compacted
  snapshot.
- **Root cause:** The upstream SDK compacts snapshots by finding the first line
  exactly equal to `root`. Adding a title, `[ref=...]`, or `loc=...` to the
  document root causes the parser to start at an iframe's `root` line instead.
- **Fix:** Render `RootWebArea` as bare `root` with no metadata and never
  collapse it as a single-child container.

### 29. Same-process iframe AX trees are lazily computed

- **Symptom:** Calling `getPartialAXTree` on an iframe's `contentDocument`
  returns only the top two nodes.
- **Root cause:** Chrome computes frame accessibility lazily unless asked for
  the full tree of that `frameId`.
- **Fix:** Enumerate frames via `Page.getFrameTree`, query
  `Accessibility.getFullAXTree({ frameId })`, and attach the subtree under the
  element returned by `DOM.getFrameOwner`.

### 30. Cross-process frames (OOPIFs) are absent from page frame and AX trees

- **Symptom:** Cross-origin iframe contents never appear in snapshots.
- **Root cause:** OOPIFs run in separate renderer processes and appear only as
  `type: "iframe"` targets in `Target.getTargets`.
- **Fix:** Attach to each `type: "iframe"` target, fetch its own DOM and AX
  tree, anchor it via `DOM.getFrameOwner(frameId)` on the host session, track
  visited sessions to prevent cycles, and detach in `finally`.

### 31. `backendDOMNodeId` resets per renderer process

- **Symptom:** Clicking an element inside an OOPIF hits an unrelated element on
  the host page or reuses the wrong ref and locator.
- **Root cause:** Each renderer process numbers `backendDOMNodeId` starting from
  1, so OOPIF node ids collide with host page ids.
- **Fix:** Key snapshot refs by `${frameId ?? "page"}\0${backendDOMNodeId}` and
  attach `frameId` on frame ref entries so the SDK resolves them in the right
  frame.

### 32. Viewport pruning by ancestor bounds drops portal-mounted modals

- **Symptom:** Fixed-position dialogs mounted in a React portal container (for
  example a 0x0 wrapper at the bottom of the document) disappear from viewport
  snapshots even though their buttons are visible on screen.
- **Root cause:** Dropping a subtree whenever its parent's bounding box fell
  outside the viewport deleted visible positioned descendants.
- **Fix:** Keep a node when it or any non-frame descendant overlaps the viewport
  (`hasVisibleDescendant` with memoization), while never letting loaded content
  inside an offscreen iframe mark its host iframe visible.

### 33. Top-level viewport filtering must not filter frame-local nodes

- **Symptom:** Visible same-process and cross-process iframe content disappears
  under `scope: "only_within_viewport"`.
- **Root cause:** `DOMSnapshot.captureSnapshot` returns layout boxes for the top
  document, not child frame viewports, so frame nodes are absent from the
  visible set.
- **Fix:** Follow host `iframe` visibility: nodes marked `fromFrame` pass
  visibility once their owning `iframe` passes.

### 34. Full-page snapshots with locator validation are slow on large DOMs

- **Symptom:** A full-page Wikipedia snapshot took 13.5s (181k chars, 2746 refs),
  and Hacker News viewport snapshots measured 39.7k chars (465 refs).
- **Root cause:** The SDK validates every advertised `loc=` locator against the
  accessibility tree.
- **Fix:** Expose `snapshotFast(page)` which calls `page.snapshot()` with
  `includeStableLocator: false`, keeping refs registered and clickable while
  cutting wall time by 1.6x to 2.8x (and dropping the 13.5s Wikipedia full-page
  run to 625ms).

## Browser and E2E suite constraints

### 35. HTTP 4xx/5xx `page.goto` behavior, cascading E2E failures, headless clipboard, and Chromium downloads

- **HTTP 4xx/5xx with vs without body:** Chromium rejects `page.goto` with
  `net::ERR_HTTP_RESPONSE_CODE_FAILURE` on an empty 404/500 body (leaving no
  status code on the thrown error), whereas 404/500 with an HTML body resolves
  normally. Use `page.fetch()` (same-origin or CORS) or Node `fetch()` to read
  status codes reliably.
- **Upstream E2E sequencing and process leaks:** Upstream E2E cases share state
  in one space and enforce a 3-page budget; running a mid-suite case alone fails
  without its predecessors (use `EGO_BROWSER_REAL_E2E_ONLY` with a prefix list),
  and orphaned Chromium processes can exhaust Windows desktop heap
  (`exit code 3221225794`, `STATUS_DLL_INIT_FAILED`).
- **Open browser limit: headless clipboard paste.** `navigator.clipboard` returns
  `NotAllowedError` and `Input.dispatchKeyEvent` with `commands: ["paste"]`
  inserts nothing in headless Chromium even when clipboard permissions are
  granted. Workaround: use `page.keyboard.insertText()`.
- **Historical browser limit: Chromium 155 downloads (passes on Chrome 158+).**
  Earlier Chrome 155 builds refused explicit `downloadPath` values (`canceled`)
  and reported `completed` without writing files when no path was given.
  Automated downloads pass on Chrome 158+. Fetching bytes directly via
  `page.fetch(url, { saveAs })`, Node `fetch()`, or in-page `evaluate()`
  `arrayBuffer()` remains available when bypassing browser download flows.

## Known boundaries

- **Single-process active-tab tracking per space:** CDP exposes no foreground-tab
  query, so `WindowsBindings` tracks active tabs per space in memory within each
  process rather than syncing active-tab focus across separate processes.
- **Independent parallel agents:** Although simultaneous cold starts on one port
  serialize via an atomic launch lock and `TaskSpaceRegistry` re-reads from disk
  on read operations, independent parallel agents should still use separate
  `EGO_WIN_PORT` and `EGO_WIN_PROFILE_DIR` values for full cookie and session
  isolation.
- **Nested multi-level OOPIFs:** Top-level documents, same-process frames, and
  direct cross-process iframes (OOPIFs) are captured in snapshots; nested
  multi-level OOPIFs (an OOPIF hosted inside another OOPIF) are not yet flattened
  into top-level snapshots.
- **Single profile per instance:** `listProfiles()` returns `Default` only; CDP
  cannot switch Chrome profiles on a running instance.
- **In-page cursor overlay:** Disabled by default in headless mode
  (`EGO_WIN_CURSOR=1` to enable) and enabled by default in headed mode
  (`EGO_WIN_CURSOR=0` to disable), with `aria-hidden="true"` on
  `#__ego_win_overlay` so action badges never pollute accessibility snapshots.

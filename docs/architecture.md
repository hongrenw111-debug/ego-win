# Architecture

Two halves, one seam.

```
script on stdin
      |
      v
upstream SDK (vendored, unmodified)      vendor/sdk/index.js
      |  globalThis.ego
      v
native bindings over CDP                 src/bindings.mjs
      |  DevTools protocol
      v
Chrome / Edge / Brave                    your install
```

## The seam

The SDK never talks to a browser directly. Every browser call goes through
`globalThis.ego`, and the SDK expects a specific contract:

- Task spaces are numeric ids with `ownership` of `agent`, `agentDelegatedToUser`,
  or `user`.
- A created task space exposes one default tab, which the SDK labels `p1` and
  writes to its own page ledger.
- `snapshot()` returns `{ content, refs }`, where `content` is an indented tree
  of `role "name" [ref=N]` lines and each ref carries `backendNodeId` (plus
  `frameId` for frame nodes).
- Handing a space off to the user blocks CDP messages and mutating native calls
  with `EGO_TASK_SPACE_USER_IN_CONTROL` until the agent takes control back.

The SDK serializes native calls through `NativeOperationGate`, so the binding
layer keeps a single selected-space cursor.

## What each layer owns

**Upstream SDK.** Page model and labels, ref resolution (`@N`, `loc=css:`,
`loc=role:`, `xpath=`), actionability checks, waits, dialogs, downloads,
clipboard, site learnings, the CLI, and `help()`. None of it is reimplemented
here.

**This port.** Task spaces as attributed tab sets in a shared browser profile,
tab listing scoped to the selected space, the accessibility snapshot, the
in-page cursor, DPAPI credential storage, and the CLI launcher that starts or
attaches to a browser.

## Data flow for one call

A script calls `page.click("@21")`. The SDK resolves `@21` to a backend node id
through its ref map, asks the binding layer for the element center through CDP,
scrolls it into view, and dispatches input events. The binding layer makes
`snapshot()` produce real backend node ids and keeps the active task space
selected.

**A space is a set of tabs, not a browser context.** Native Ego Lite runs a
Space as a window in one browser, so every Space shares that profile and its
cookies. Task spaces here do the same: tabs live in one profile and are
attributed to the space that requested them, so persistent logins survive
restarts. An earlier design created a separate Chrome browser context per space;
Chrome keeps `Target.createBrowserContext` data in memory only, so logins
vanished when the browser closed.

Two areas require translation rather than a straight CDP pass-through:

- **Tab ownership replaces browser-context scoping.** Because spaces share one
  profile, the port attributes each tab from the call that created it:
  - A `Target.createTarget` sent by the SDK is matched to its response by
    request id, and that response names the tab.
  - A popup arrives as a `Target.targetCreated` event, and its `openerId` chain
    (checked against persisted tabs and synchronous in-memory `#attributedTabs`)
    identifies the owning space.
  - A tab created directly by `createTaskSpace` or `createTab` is attributed on
    creation.
- **Tab activity is not queryable.** CDP has no query that reports which tab is
  foreground. The port tracks every `Target.activateTarget` and foreground
  `Target.createTarget` the SDK sends so `listTabs()`, `snapshot()`, and the
  in-page cursor target the active tab.

## State

`%LOCALAPPDATA%\ego-win\state\task-spaces.json` holds the task-space registry
and `%LOCALAPPDATA%\ego-win\state\endpoint.json` records ownership of a browser
ego-win started. When `EGO_WIN_PORT` or `--connect` selects an explicit port,
both files live under `state/port-<port>/`, isolating concurrent agents on
separate ports and profiles so they cannot mark each other's spaces stale or
overwrite each other's ownership record.

Registry mutations acquire a dynamically resolved lock file, re-read the JSON
document under the lock, and write via a unique temp file plus atomic rename.
Concurrent loads deduplicate their `Target.getTargets` check and take the lock
before persisting stale updates.

When a browser restarts (its CDP endpoint changes) or all tabs in a space are
closed, the space is marked `stale` with an empty tab list instead of deleted.
Its numeric id and name stay reserved and its profile cookies survive, so
resuming tells the caller to open a fresh page with `task.newPage()`.

Page labels and ref maps are the SDK's own state under `EGO_BROWSER_STATE_DIR`,
separate from this port's registry.

## Snapshot contract

The snapshot returned by `ego.snapshot()` must match the native text shape that
the SDK parses:

- **The first line is a bare `root`.** The SDK compacts a snapshot by finding
  the first line equal to `root` and re-rendering that subtree from depth zero.
  A name, ref, or locator on that line shifts frame content to the top level.
- **Frame content nests under its `iframe` node.** The SDK parses frame-local
  refs from an `iframe` line followed by an indented `root` line.
- **Links carry their href, and `loc=href:` only when unique.** Repeated
  destinations carry no locator so resolution stays unambiguous.
- **Refs carry frame provenance.** Backend node ids reset per renderer process,
  so OOPIF refs are keyed by `(frameId, backendNodeId)` and expose `frameId`.

Chrome's `Accessibility.getFullAXTree` drops nodes it considers uninteresting,
leaving dangling `parentId` values. `src/page-tree.mjs` rebuilds the hierarchy
from `DOM.getDocument({ pierce: true })` and wraps orphan top-level nodes in a
synthetic `RootWebArea` when the document lacks one. Temporary page and OOPIF
CDP sessions attached during `snapshot()` are detached in `finally` blocks via
`Target.detachFromTarget`.

Frames require three mechanisms: same-process frames are queried with
`Accessibility.getFullAXTree({ frameId })`, mapped back to their owner with
`DOM.getFrameOwner`, and cross-process frames (OOPIFs) are attached through
their own `type: "iframe"` targets.

## Known differences from macOS Ego Lite

- **Profiles.** `listProfiles()` reports the single profile the connected
  browser runs against. CDP cannot switch a browser profile at runtime, and
  unknown profile ids return `EGO_PROFILE_NOT_FOUND`.
- **User control.** Handoff updates the registry and blocks `sendCDPMessage`,
  `listTabs`, `createTab`, `snapshot`, `setAgentTaskState`, and
  `animationHighlightMouseToPosition` with `EGO_TASK_SPACE_USER_IN_CONTROL`.
  Permission prompts and device choosers cannot be intercepted before Chrome
  displays them.
- **`ego.getBrowserVersion()`.** Reports the Chromium version rather than an
  Ego Lite application version. Call it as a method on `globalThis.ego`.
- **No in-browser chrome.** The port draws the agent cursor in the page and
  stores task-space state on disk; there is no Spaces window UI.

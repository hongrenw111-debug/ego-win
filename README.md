# ego-win

Windows host for the [ego lite](https://github.com/citrolabs/ego-lite) browser
SDK.

Ego Lite ships as a macOS application. Its agent-facing SDK is open source and
MIT licensed, and it runs on top of `globalThis.ego`, a set of native bindings
that the macOS app injects into the Node sandbox. Those bindings are the only
piece missing on Windows.

This project implements that binding layer over the Chrome DevTools Protocol
against an existing Chrome, Edge, or Brave installation. The upstream SDK above
the bindings runs unmodified: `vendor/sdk/index.js` is vendored byte-identical
at a pinned commit, and `Page`, refs, locators, waits, dialogs, downloads, and
learnings come directly from upstream code.

## Install

```bash
git clone <this repo> ego-win
cd ego-win
node bin/ego-browser.mjs --status
```

Requires Node 22 or newer and any Chromium-based browser. No separate browser
download is needed: ego-win launches the browser you already have or attaches to
one running with a debugging port.

## Use

```bash
node bin/ego-browser.mjs < script.mjs
```

Scripts use the upstream API unchanged:

```js
const task = await taskSpace("inspect example");
const page = task.page("p1");
await page.goto("https://example.com");
console.log(await page.snapshot());
await task.finish({ keep: [] });
```

## Credentials

ego-win launches with its own browser profile under
`%LOCALAPPDATA%\ego-win\profile`, separate from your daily browser, so sites you
are signed into elsewhere are not signed in here. Task spaces inside one ego-win
browser share that profile so persistent logins survive restarts. Store a
credential so a script can sign in on its own:

```bash
printf '%s' "$PASSWORD" | ego-win secret set github.com --username me
ego-win secret list
ego-win secret check github.com
ego-win secret remove github.com
```

The password is read from stdin, so it never appears on the command line or in
shell history. Windows DPAPI encrypts it for the current Windows user on this
machine; the vault file stores ciphertext only, and `secret list` never prints a
password. Scripts read credentials with `await credential("github.com")` and
fill login forms directly without printing them.

## Agent skill

```bash
node scripts/install-skill.mjs --skills-dir ~/.agents/skills --bin-dir <dir-on-PATH>
```

Installs the skill into `~/.agents/skills/ego-win` (override with `--skills-dir`
or `EGO_WIN_SKILLS_DIR`) and writes `ego-win` / `ego-win.cmd` command shims into
`--bin-dir` (default `./bin`). Pass `--name <other>` to install under a
different name.

## Commands

- `ego-win` (or `node bin/ego-browser.mjs`) reads a script from stdin and runs it.
- `--help` / `-h` prints CLI usage without launching a browser.
- `--status` prints the connected browser endpoint as JSON.
- `--stop` closes the browser ego-win started (refuses to stop a foreign browser).
- `--connect <port|url>` targets a specific debugging port or URL (also honored
  by `--status` and `--stop`).
- `secret <set|list|check|remove>` manages DPAPI-encrypted per-host credentials.

## Environment

- `EGO_WIN_PORT` debugging port, default `9333`. Setting an explicit port also
  isolates `task-spaces.json` and `endpoint.json` under `state/port-<port>/`.
- `EGO_WIN_DATA_DIR` state, vault, and profile root, default `%LOCALAPPDATA%\ego-win`.
- `EGO_WIN_PROFILE_DIR` browser profile directory, default under `EGO_WIN_DATA_DIR`.
- `EGO_WIN_HEADED=1` shows the browser window. Headless is the default.
- `EGO_WIN_CURSOR` controls the in-page agent cursor overlay (`aria-hidden="true"`):
  disabled by default in headless mode (`EGO_WIN_CURSOR=1` enables it) and enabled
  by default in headed mode (`EGO_WIN_CURSOR=0` disables it).
- `EGO_WIN_SDK` path to an alternate SDK bundle, default `vendor/sdk/index.js`.
- `EGO_WIN_CHROME` path to a specific browser binary.
- `EGO_WIN_DEBUG=1` logs tab and task-space resolution to stderr.

## Verify

```bash
npm test              # unit and regression tests for bindings, CLI, transport, secrets
npm run check:hygiene # verifies zero local path/secret leaks and untouched vendor SDK
npm run combo         # 16-case headless Chromium integration suite (local loopback HTTP)
npm run e2e           # upstream real-browser suite against this port
```

`npm run e2e` runs the upstream real-browser suite against this binding layer.
Automated downloads pass on Chrome 158+ (older Chrome 155 builds refused explicit
download directories); headless clipboard paste (`page.keyboard.paste`) remains
the known browser-level limitation, documented with measurements in
[docs/windows-pitfalls.md](docs/windows-pitfalls.md).

`npm run combo` runs 16 real-browser integration scenarios where features meet:
shadow DOM inside iframes, worker popups, upload dialogs, stale refs after DOM
swaps, two spaces on one browser, `snapshotFast`, canvas coordinates, streaming
virtual lists, end-to-end form login, and HTTP error status handling.

## How it works

The SDK serializes native calls through its own operation gate, so one task
space is selected per awaited call. The binding layer keeps one selected space,
one CDP WebSocket, and a locked JSON task-space registry on disk.

Task spaces share one browser profile and isolate tabs by exact attribution
(matching `Target.createTarget` responses and popup `openerId` chains), so
persistent logins survive browser restarts. Registry reads refresh from disk and
cold-start browser launches serialize via an atomic file lock.

### Boundaries

- **Single-process active-tab tracking per space:** CDP exposes no foreground-tab
  query, so active-tab state is tracked per space in memory from the current
  process's `Target.activateTarget` and foreground `Target.createTarget` calls.
- **Isolated port and profile for independent parallel agents:** give each
  independent parallel agent its own `EGO_WIN_PORT` and `EGO_WIN_PROFILE_DIR` so
  cookies, tabs, and state files (`state/port-<port>/`) stay completely isolated.
- **Frame snapshot depth:** snapshots capture top-level documents, same-process
  frames, and direct cross-process iframes (OOPIFs), but nested multi-level
  OOPIFs (an OOPIF inside another OOPIF) are not yet flattened into top-level
  snapshots.
- **Single profile per running browser:** `listProfiles()` returns `Default`
  only; CDP cannot switch Chrome profiles at runtime.

See [docs/architecture.md](docs/architecture.md) for the contract between the
SDK and native bindings, and [docs/windows-pitfalls.md](docs/windows-pitfalls.md)
for Windows-specific Chromium, CDP, and Node runtime pitfalls.

## License

This project (`ego-win`) is licensed under the **PolyForm Noncommercial License 1.0.0** (SPDX: `PolyForm-Noncommercial-1.0.0`); see [LICENSE](LICENSE).

- **Free for noncommercial use**: Personal study, academic research, and noncommercial use are free (keep the Required Notice and license terms).
- **Commercial use requires prior written permission**: Any commercial use — including commercial product integration, SaaS hosting, paid app store or Skill marketplace listing/resale, or use for commercial advantage — requires a separate written commercial license from the author in advance.
- **非商业许可声明**：个人学习、科研与非商业用途免费；任何商业化用途（包括商业产品集成、SaaS 托管、付费应用商店/Skill 市场上架转售等）必须事先取得作者书面商业许可。
- Commercial licensing inquiries: `hongrenw111@gmail.com`
- Required Notice: `Copyright 2026 hongrenw111-debug (https://github.com/hongrenw111-debug)`

## Upstream license

The vendored upstream SDK and its test suite under `vendor/` remain MIT licensed; see
`vendor/sdk/LICENSE.upstream` and `vendor/upstream/LICENSE`.

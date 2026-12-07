---
name: ego-win
description: Run browser automation on Windows with the ego lite SDK (ego-win). Use when you need to drive Chrome or Edge from a script, keep the user's browsing undisturbed, and act on pages by semantic refs instead of round-tripping screenshots. ego-win is a Windows host for the ego lite SDK, so its API is the upstream ego-browser API.
---

# ego-win

A Windows host for the [ego lite](https://github.com/citrolabs/ego-lite) browser SDK.
It implements the `globalThis.ego` native bindings over the Chrome DevTools
Protocol, so the unmodified upstream SDK runs on Windows and agents get the whole
`Page` and `TaskSpace` API.

Run scripts with:

```bash
ego-win < script.js
```

Or run the CLI directly from a checkout:

```bash
node path/to/ego-win/bin/ego-browser.mjs < script.js
```

## Write one script per round

A round is one process. Task spaces, tabs, and page labels persist; JavaScript
variables do not. Write each round as a complete file that prints what the next
round needs.

```js
const task = await taskSpace("checkout flow");
console.log("spaceId", task.spaceId);
const page = task.page("p1");
await page.goto("https://example.com/");
console.log(await page.snapshot());
```

Start with `help()` or `help("page.click")` to print the API signatures.
It prints by itself, so do not wrap it in `console.log`. Available calls include
`Page.goto`, `click`, `fill`, `press`, `selectOption`, `setInputFiles`,
`screenshot`, `waitForSelector`, `waitForURL`, `waitForFunction`, `evaluate`,
`fetch`, `cdp`, `mouse.*`, `keyboard.*`, `TaskSpace.newPage`, `tabs`, `adopt`,
`handOff`, and `finish`.

## The workflow that works

1. **One task space per goal.** `taskSpace(name)` creates it or resumes it by
   name. To resume by id in a later round, pass the numeric id the previous
   round printed (`console.log(task.spaceId)`); an unknown id throws
   `task space not found`.
2. **`p1` is the first page.** Navigate it; do not open a new page per URL.
3. **Observe, then act.** Take a snapshot to choose targets. Act by the printed
   ref (`page.click("@21")`) or by a stable locator (`loc=css:`, `loc=role:`,
   `loc=href:`, `text=`, `xpath=`). Refs are short-lived, so re-snapshot after a
   navigation or a DOM change.
4. **Wait on a condition, not a delay.** Use `waitForSelector`, `waitForURL`, or
   `waitForFunction`. A snapshot shows the current moment and does not wait.
5. **Print a snapshot at the end of the round.** That gives the next round its
   starting view without an extra observation turn.
6. **Finish once.** `await task.finish({ keep: [] })` closes the space and its
   pages. Keep a page only when the user asked for the result to stay open.

Element actions accept a `label` option, a short description of the action shown
next to the on-page agent cursor.

## Media and visual work

Use `page.screenshot({ path: "./page.png" })` for canvas, maps, and editors that
have no DOM semantics, then act with `page.mouse.*` and `page.keyboard.*` in
coordinates. Semantic snapshots are cheaper and more reliable whenever the page
has real DOM.

## Keeping the cost down

A snapshot is the expensive call. On real pages, one viewport snapshot measured
39.7k characters (about 9.9k tokens, 465 refs) on Hacker News, and a full-page
snapshot of a long Wikipedia article was 181k characters (about 45k tokens) and
took 12 seconds. Pick the cheapest observation that answers the question:

- **Extract data with `page.evaluate()`.** Reading the same Hacker News page
  that way cost 4.1k characters, roughly a tenth of the snapshot.
- **Target known elements with a stable locator.** `loc=css:`, `loc=role:`,
  `loc=href:`, and `text=` need no snapshot.
- **Use `snapshotFast(page)` when clicking by ref.** It takes a viewport
  snapshot without locator metadata, measured 1.6x to 2.8x faster and 24% to 30%
  smaller on Wikipedia, GitHub, and Hacker News. Its refs stay clickable because
  it calls the SDK's own `Page.snapshot`. Use plain `page.snapshot()` only when
  you need locators that survive a re-snapshot. Call it as
  `await snapshotFast(task.page("p1"))`.
- **Locator validation dominates full-page time.** The SDK checks every
  advertised locator against the accessibility tree, so a page with 2746 refs
  pays once per ref. A full-page snapshot of a long article took 13.5s with
  locators and 625ms without.
- **Know what the default scope shows.** `page.snapshot()` captures the viewport,
  not the full page. Content below the fold is absent until you scroll. On a
  short page, a paragraph appended at `top: 751` in a 705px viewport did not
  appear until `window.scrollTo` ran. Scroll to the target or pass
  `scope: "full_page"` before concluding an element is missing.
- **Portal overlays still appear in viewport snapshots.** Dialogs mounted in a
  zero-height portal container at the end of the document remain visible in the
  snapshot because visibility checks descendants (measured: `container` to
  `button "关闭" [ref=4]` under a host at `top: 6000px, height 0`). Click the
  close control by ref or `loc=role:` instead of guessing coordinates.
- **Avoid `scope: "full_page"`** on long pages unless needed.

## Sharing the browser

Two agents can drive one browser at the same time. Each space owns the tabs that
its own requests created, and a space never sees another space's tabs, so
`listTabs`, `snapshot`, and `finish` stay within the agent's own work.

**Cookies are shared across spaces in one browser.** Every space uses the same
browser profile so persistent logins survive restarts. A cookie set in one space
is immediately visible to another space on the same site.

When two tasks must run in parallel with separate cookies on the same site, give
each agent its own port and profile directory:

```bash
EGO_WIN_PORT=9335 EGO_WIN_PROFILE_DIR=./.ego-profiles/agent-a ego-win < agent-a.mjs
EGO_WIN_PORT=9336 EGO_WIN_PROFILE_DIR=./.ego-profiles/agent-b ego-win < agent-b.mjs
```

Setting `EGO_WIN_PORT` namespaces `task-spaces.json` and `endpoint.json` under
`state/port-<port>/`, so concurrent agents never mark each other's spaces stale
or overwrite each other's browser ownership record.

## Saving files

Automated downloads (`page.waitForEvent("download")`) pass on Chrome 158+
(older Chrome 155 builds refused explicit download directories). When you want
to fetch bytes directly without triggering the browser download manager, three
approaches produce identical SHA-256 output:

```js
// Same origin: fetch inside the page with page cookies and CORS rules.
await page.fetch("/export/report.csv", { saveAs: "./out/report.csv" });

// Any origin for a public file: Node's fetch has no CORS restriction.
const response = await fetch(url);
await writeFile("./out/report.csv", Buffer.from(await response.arrayBuffer()));

// Any origin requiring page cookies: navigate first, then read bytes in page.
await page.goto(url, { waitUntil: "domcontentloaded" });
const base64 = await page.evaluate(async () => {
  const buffer = await (await fetch(location.href)).arrayBuffer();
  let text = "";
  for (const byte of new Uint8Array(buffer)) text += String.fromCharCode(byte);
  return btoa(text);
});
await writeFile("./out/report.csv", Buffer.from(base64, "base64"));
```

For a URL that only responds to a real navigation (such as a redirect chain or a
one-time link), use the third form.

## When a space's pages are gone

A space outlives the browser, but its tabs do not. After a browser restart,
`task.page("p1")` fails with `page label not found`. The space keeps its id and
its profile cookies, so call `await task.newPage()` and continue instead of
creating a new space name.

## An error status with a body is a normal page

Whether `page.goto` rejects on a 4xx or 5xx depends on whether the response has
a body. Measured on a local server and on httpbin:

| Response | `page.goto` | What the page shows |
|---|---|---|
| 404 with an empty body | rejects `ERR_HTTP_RESPONSE_CODE_FAILURE` | Chromium error page, `chrome-error://chromewebdata/` |
| 404 with HTML in the body | resolves | the server's page, status 404 |
| 500 with an empty body | rejects `ERR_HTTP_RESPONSE_CODE_FAILURE` | Chromium error page |
| 500 with HTML in the body | resolves | the server's page |

When `page.goto` rejects, the status code is absent from the error and the
response body never arrives. Read the status with `page.fetch`, which returns
`{ ok, status, statusText, url, headers, body }`:

```js
const res = await page.fetch("https://example.com/missing");
```

`page.fetch` runs `window.fetch` inside the page, obeying CORS and using page
cookies. For a cross-origin URL without CORS headers, use Node's `fetch`.

## Logging in

Spaces share the browser profile, so persistent cookies remain on disk across
restarts and later spaces see them.

If the login form can be automated, store a credential and read it with
`credential(host)`:

```js
const cred = await credential("github.com");
if (!cred) throw new Error("no stored credential for github.com");
await page.fill('loc=css:input[name="login"]', cred.username);
await page.fill('loc=css:input[name="password"]', cred.password);
await page.click('loc=role:button[name="Sign in"]');
```

Rules for using `credential(host)`:

- **Never print, log, or return the password.** Fill the form and move on.
- **Use it only to sign in.** Do not copy it into page text, query strings, or
  unrelated requests.
- **`host` is the site** without scheme, path, or `www.`. Passing a URL reduces
  it to the host; malformed hosts throw `TypeError`.
- **A missing entry is normal.** Ask the user to run
  `ego-win secret set <host> --username <name>` with the password on stdin. Do
  not ask the user to paste a password into chat.

If the site rejects automated sign-in, run with `EGO_WIN_HEADED=1`, open the
login page, call `task.handOff()` so the user signs in manually, then resume
with `takeOverTaskSpace(id)`.

## User control

`task.handOff()` transfers control to the user for a CAPTCHA or 2FA. While the
user holds control, `sendCDPMessage`, `listTabs`, `createTab`, `snapshot`,
`setAgentTaskState`, and `animationHighlightMouseToPosition` fail with
`EGO_TASK_SPACE_USER_IN_CONTROL` until `takeOverTaskSpace(id)` runs. Use
`task.waitForControl()` only when the current script must wait in place. Do not
work around a stop; report it.

**The hard stop replaces the run's stdout.** When a call hits the user-control
guard, the SDK drops buffered stdout lines and prints only its guidance text. A
script that catches the error and exits 0 can still emit no buffered stdout. Keep
handoff checks in their own round and write diagnostics to `process.stderr`.

## Environment

- `EGO_WIN_HEADED=1` shows the browser window. Headless is the default.
- `EGO_WIN_PORT` debugging port (default 9333). Setting it isolates state under
  `state/port-<port>/`.
- `EGO_WIN_DATA_DIR` state, vault, and profile root (default `%LOCALAPPDATA%\ego-win`).
- `EGO_WIN_PROFILE_DIR` browser profile directory (default under `EGO_WIN_DATA_DIR`).
- `EGO_WIN_CURSOR` controls the in-page agent cursor overlay (`aria-hidden="true"`):
  disabled by default in headless mode (`EGO_WIN_CURSOR=1` to enable) and enabled
  by default in headed mode (`EGO_WIN_CURSOR=0` to disable).
- `EGO_WIN_DEBUG=1` logs tab and task-space resolution to stderr.
- `EGO_WIN_SDK` path to an alternate SDK bundle.
- `EGO_WIN_CHROME` path to a specific Chromium binary.

## Limits on this port

- **Spaces share one profile.** All spaces inside one browser instance see the
  same cookies. The profile is ego-win's own, separate from the user's daily
  browser.
- **Single-process active-tab tracking per space.** Active-tab focus is tracked
  in memory per process; give independent parallel agents their own
  `EGO_WIN_PORT` and `EGO_WIN_PROFILE_DIR`.
- **Nested multi-level OOPIFs.** Same-process frames and direct cross-process
  iframes (OOPIFs) are captured in snapshots; nested multi-level OOPIFs are not
  yet flattened into top-level snapshots.
- **One browser profile per instance.** `listProfiles()` returns `Default` only;
  CDP cannot switch profiles at runtime.
- **No clipboard paste in headless.** `page.keyboard.paste()` cannot read the
  system clipboard in headless mode. Use `page.keyboard.insertText(text)`.
- **No in-browser Spaces UI.** Task spaces exist as attributed tab sets in a
  shared profile and a JSON registry under the data directory, with no window
  chrome.
- **`ego.getBrowserVersion()`.** Reports the Chromium version rather than an Ego
  Lite app version. Call it as a method on `globalThis.ego`; a bare
  `getBrowserVersion()` throws `ReferenceError`.

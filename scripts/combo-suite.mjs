// Combination scenarios, run against the port through the normal CLI.
//
// The upstream suite covers each feature on its own. This covers the places
// where two of them meet, which is where a regression is easiest to miss: a
// shadow root inside a frame, a popup opened by a worker, a dialog raised by an
// upload, a ref that outlives a DOM change. Every case runs in its own task
// space and reports pass or fail with the reason, and a failing case does not
// stop the ones after it.
//
// Run: node scripts/combo-suite.mjs   (or npm run combo)
import { spawn } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(here);
const workDir = join(root, ".ego-run", "combo");

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function page(body, title = "Combo fixture") {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;
}

const ROUTES = {
  "/": () =>
    page(
      `<h1>Host</h1>
       <p id="host-marker">Host sibling marker</p>
       <button id="direct-popup">direct popup</button>
       <button id="delayed-popup">delayed popup</button>
       <button id="worker-popup">worker popup</button>
       <input id="upload" type="file">
       <div id="upload-out">no upload</div>
       <script>
         document.getElementById("direct-popup").addEventListener("click", () => {
           window.open("/popup?via=direct", "_blank");
         });
         document.getElementById("delayed-popup").addEventListener("click", () => {
           setTimeout(() => window.open("/popup?via=delayed", "_blank"), 250);
         });
         document.getElementById("worker-popup").addEventListener("click", () => {
           const source = "self.onmessage = () => postMessage('worker-ready');";
           const worker = new Worker(URL.createObjectURL(new Blob([source], { type: "text/javascript" })));
           worker.onmessage = (event) => {
             window.__workerSaid = event.data;
             window.open("/popup?via=worker", "_blank");
           };
           worker.postMessage(1);
         });
         document.getElementById("upload").addEventListener("change", (event) => {
           const accepted = confirm("upload " + event.target.files.length + " file(s)?");
           document.getElementById("upload-out").textContent = accepted ? "confirmed" : "declined";
         });
       </script>`,
    ),
  "/popup": () => page(`<h1>Popup</h1><p id="popup-marker">Popup body</p>`, "Combo popup"),
  "/frame": () =>
    page(`<h2 id="frame-marker">Frame marker</h2><button id="frame-button">Frame button</button>`),
  "/shadow-frame": () =>
    page(
      `<h2 id="shadow-frame-marker">Shadow frame marker</h2>
       <x-host id="shadow-host"></x-host>
       <script>
         customElements.define("x-host", class extends HTMLElement {
           constructor() {
             super();
             const root = this.attachShadow({ mode: "open" });
             root.innerHTML = '<button id="shadow-button">Shadow in frame</button>';
           }
         });
       </script>`,
    ),
  "/frames": () =>
    page(
      `<h1>Frame host</h1><iframe src="/frame" width="420" height="180"></iframe>
       <iframe src="/shadow-frame" width="420" height="180"></iframe>`,
    ),
  "/nested-outer": () =>
    page(
      `<h2 id="outer-marker">Nested outer marker</h2>
       <iframe src="/nested-inner" width="380" height="140"></iframe>`,
    ),
  "/nested-inner": () => page(`<h3 id="inner-marker">Nested inner marker</h3>`),
  "/nested": () => page(`<h1>Nested host</h1><iframe src="/nested-outer" width="480" height="320"></iframe>`),
  "/long": () =>
    page(
      `<h1 id="top-marker">Top marker</h1>
       <div style="height: 2400px">spacer</div>
       <h2 id="bottom-marker">Bottom marker</h2>`,
    ),
  "/mutating": () =>
    page(
      `<h1>Mutating host</h1>
       <div id="slot"><button id="slot-button" onclick="window.__slotClicks = (window.__slotClicks||0)+1">Slot button</button></div>
       <div id="out">untouched</div>`,
    ),
  "/controls": () =>
    page(
      `<h1>Control matrix</h1>
       <div id="log"></div>
       <button id="plain" onclick="mark('plain')">Plain</button>
       <button id="disabled" disabled onclick="mark('disabled-FIRED')">Disabled</button>
       <button id="nearby" onclick="mark('nearby')">Nearby</button>
       <button id="open-modal" onclick="showModal(); mark('opened')">Open modal</button>
       <button id="open-menu" onclick="toggleMenu()">Open menu</button>
       <div class="menu" id="menu"><div onclick="mark('menu-b')">Menu item B</div></div>
       <div id="hover"><span>Hover me</span><div class="sub" onclick="mark('hovered')">Hover-only target</div></div>
       <input type="checkbox" id="cb" checked onchange="mark('cb:'+this.checked)">
       <label><input type="radio" name="r" value="y" onchange="mark('radio:y')"> Y</label>
       <select id="sel" onchange="mark('select:'+this.value)"><option value="a">A</option><option value="c">C</option></select>
       <button aria-label="保存设置" onclick="mark('aria')">&#128190;</button>
       <span id="shadow-host"></span>
       <iframe id="frame" srcdoc="&lt;button onclick='parent.mark(&quot;iframe&quot;)'&gt;Inside frame&lt;/button&gt;"></iframe>
       <div class="overlapped"><button id="covered" onclick="mark('covered')">Covered</button><div class="cover"></div></div>
       <div style="height:1200px">spacer</div>
       <button id="below" onclick="mark('below')">Below fold</button>
       <div id="portal-host"><div class="Modal-wrapper" id="modal" style="display:none">
         <div class="Modal"><button class="Modal-closeButton" aria-label="关闭" onclick="hideModal(); mark('modal-closed')">x</button>
         <h3>Sign in</h3><button id="confirm" onclick="hideModal(); mark('confirmed')">Confirm</button></div>
       </div></div>
       <style>
         body { margin: 0; font-family: system-ui; }
         #log { position: fixed; right: 6px; top: 6px; width: 200px; background:#111; color:#0f0; font:11px monospace; z-index: 9999; }
         #portal-host { position: absolute; top: 6000px; height: 0; width: 100%; }
         .Modal-wrapper { position: fixed; inset: 0; background: rgba(0,0,0,.3); display: flex; align-items: center; justify-content: center; }
         .Modal { position: relative; background: #fff; width: 320px; padding: 20px; }
         .Modal-closeButton { position: absolute; top: 4px; right: 4px; width: 32px; height: 32px; }
         .menu { display: none; } .menu.open { display: block; }
         .sub { display: none; } #hover:hover .sub { display: block; }
         .overlapped { position: relative; height: 36px; }
         .cover { position: absolute; left: 0; top: 0; width: 100px; height: 36px; background: rgba(255,0,0,.12); }
         iframe { width: 300px; height: 70px; }
       </style>
       <script>
         window.mark = (m) => { document.getElementById('log').textContent += m + '\\n'; };
         window.getLog = () => document.getElementById('log').textContent.trim().split('\\n').filter(Boolean);
         window.showModal = () => { document.getElementById('modal').style.display = 'flex'; };
         window.hideModal = () => { document.getElementById('modal').style.display = 'none'; };
         window.toggleMenu = () => document.getElementById('menu').classList.toggle('open');
         document.getElementById('shadow-host').attachShadow({ mode: 'open' })
           .innerHTML = '<button onclick="window.mark(\\'shadow\\')">Shadow button</button>';
       </script>`,
    ),
  "/interactions": () =>
    page(
      `<h1>Interaction matrix</h1>
       <div id="log"></div>
       <div id="dbl" style="width:110px;height:32px;background:#dde" ondblclick="mark('dbl')">Double me</div>
       <div id="dragme" draggable="true" style="width:60px;height:30px;background:#9cf">drag</div>
       <div id="drophere" style="width:160px;height:52px;border:1px solid #333"
            ondragover="event.preventDefault()" ondrop="event.preventDefault();mark('dropped')">drop here</div>
       <div id="sb" style="height:90px;overflow:auto;border:1px solid #bbb;width:220px"
            onscroll="mark('scrolled:'+(this.scrollTop>0))">
         <div style="height:28px">i1</div><div style="height:28px">i2</div>
         <div style="height:28px">i3</div><div style="height:28px">i4</div>
         <div style="height:28px">i5</div><div style="height:28px">i6</div></div>
       <input id="kb" placeholder="type here">
       <button id="kb2" onclick="mark('entered')">Enter target</button>
       <form id="fm" onsubmit="event.preventDefault();mark('submitted:'+document.getElementById('q').value)">
         <input id="q" name="q"></form>
       <div id="ce" contenteditable="true" style="border:1px solid #aaa;min-height:28px;width:220px"
            oninput="mark('typed:'+this.innerText.length)"></div>
       <input type="range" id="rg" min="0" max="100" value="10" oninput="mark('range:'+Math.round(this.value))">
       <select id="multi" multiple size="4"
               onchange="mark('multi:'+Array.from(this.selectedOptions).map(o=>o.value).join(','))">
         <option value="a">A</option><option value="b">B</option><option value="c">C</option></select>
       <label for="lf">Click my label</label><input type="checkbox" id="lf" onchange="mark('label:'+this.checked)">
       <input id="up" type="file" onchange="mark('file:'+this.files.length)">
       <button id="al" onclick="alert('x');mark('after-alert')">Alert</button>
       <button id="pm" onclick="const v=prompt('name?','dflt');mark('prompt:'+v)">Prompt</button>
       <span id="nsh"></span>
       <fieldset disabled><button id="fdis" onclick="mark('fieldset-FIRED')">Inside disabled</button></fieldset>
       <button id="fout" onclick="mark('outside-fieldset')">Outside</button>
       <button onclick="mark('dup-1')">Duplicate</button>
       <button onclick="mark('dup-2')">Duplicate</button>
       <div style="height:140px;overflow:auto;border:1px solid #ddd">
         <div style="height:220px">tall</div>
         <button id="deep" onclick="mark('deep-button')">Deep button</button></div>
       <style>
         body { margin: 0; font-family: system-ui; }
         #log { position: fixed; right: 6px; top: 6px; width: 190px; background:#111; color:#0f0; font:10px monospace; z-index: 99999; }
       </style>
       <script>
         window.mark = (m) => { document.getElementById('log').textContent += m + '\\n'; };
         window.getLog = () => document.getElementById('log').textContent.trim().split('\\n').filter(Boolean);
         document.getElementById('dragme').addEventListener('dragstart', e => e.dataTransfer.setData('text/plain','x'));
         const a = document.getElementById('nsh').attachShadow({ mode: 'open' });
         a.innerHTML = '<div id="inner"></div>';
         a.getElementById('inner').attachShadow({ mode: 'open' }).innerHTML =
           '<button onclick="window.mark(\\'nested-shadow\\')">Nested shadow button</button>';
       </script>`,
    ),
  "/streaming": () =>
    page(
      `<h1>Streaming list</h1>
       <div id="log"></div>
       <div id="feed"><div id="items"></div>
         <div style="height:200px"></div>
         <div id="sentinel">loading more...</div></div>
       <div style="height:600px">gap</div>
       <h2>Virtual list</h2>
       <div id="vlist" style="height:240px;overflow:auto;border:1px solid #999;position:relative;width:400px">
         <div id="vspacer"></div><div id="vrows"></div></div>
       <style>
         body { margin: 0; font-family: system-ui; }
         #log { position: fixed; right: 6px; top: 6px; width: 170px; background:#111; color:#0f0;
                font:10px monospace; z-index: 99; max-height: 180px; overflow:auto; }
         .item { padding: 8px 12px; border-bottom: 1px solid #ddd; }
         .vrow { position: absolute; left:0; right:0; height:32px; line-height:32px; padding-left:8px;
                 border-bottom: 1px solid #eee; }
       </style>
       <script>
         window.mark = (m) => { document.getElementById('log').textContent += m + '\\n'; };
         window.getLog = () => document.getElementById('log').textContent.trim().split('\\n').filter(Boolean);

         let loaded = 0, loading = false, done = false;
         const items = document.getElementById('items');
         const sentinel = document.getElementById('sentinel');
         function addPage() {
           if (loading || done) return;
           loading = true;
           setTimeout(() => {
             loaded += 1;
             if (loaded > 5) { done = true; sentinel.textContent = 'no more'; loading = false; return; }
             for (let i = 0; i < 10; i++) {
               const d = document.createElement('div');
               d.className = 'item';
               d.textContent = 'feed p' + loaded + ' item ' + i;
               if (loaded === 3 && i === 4) {
                 const b = document.createElement('button');
                 b.textContent = 'Page three action';
                 b.onclick = () => window.mark('page3-action');
                 d.appendChild(b);
               }
               items.appendChild(d);
             }
             window.mark('loaded-page:' + loaded);
             loading = false;
           }, 60);
         }
         // An IntersectionObserver fires only when the sentinel crosses the boundary, so
         // a load still in flight swallows the only event. Scroll fires every time.
         function maybeLoad() {
           const r = sentinel.getBoundingClientRect();
           if (r.top < innerHeight + 100 && r.bottom > -100) addPage();
         }
         window.addEventListener('scroll', maybeLoad, { passive: true });
         addPage();

         const TOTAL = 1000, ROW = 32, VISIBLE = 8;
         const vlist = document.getElementById('vlist');
         const vspacer = document.getElementById('vspacer');
         const vrows = document.getElementById('vrows');
         vspacer.style.height = (TOTAL * ROW) + 'px';
         let renderedFrom = -1, renderedTo = -1;
         function renderWindow() {
           const first = Math.max(0, Math.floor(vlist.scrollTop / ROW) - 2);
           const last = Math.min(TOTAL - 1, first + VISIBLE + 4);
           if (first === renderedFrom && last === renderedTo) return;
           renderedFrom = first; renderedTo = last;
           vrows.textContent = '';
           for (let i = first; i <= last; i++) {
             const r = document.createElement('div');
             r.className = 'vrow';
             r.style.top = (i * ROW) + 'px';
             r.textContent = 'row ' + i;
             if (i === 500) {
               const b = document.createElement('button');
               b.textContent = 'Row 500 action';
               b.onclick = () => window.mark('row500-action');
               r.appendChild(b);
             }
             vrows.appendChild(r);
           }
         }
         vlist.addEventListener('scroll', renderWindow);
         renderWindow();
       </script>`,
    ),
  "/canvas": () =>
    page(
      `<h1>Canvas editor</h1>
       <div id="log"></div>
       <div>
         <button id="tool-pen" onclick="setTool('pen');mark('tool:pen')">Pen</button>
         <button id="tool-rect" onclick="setTool('rect');mark('tool:rect')">Rect</button>
         <button id="tool-erase" onclick="setTool('erase');mark('tool:erase')">Erase</button>
         <button id="clear" onclick="clearBoard();mark('cleared')">Clear</button>
         <span id="status">tool: pen</span>
       </div>
       <canvas id="board" width="400" height="240" style="border:1px solid #333;display:block"></canvas>
       <div>Mini board</div>
       <canvas id="mini" width="160" height="80" style="border:1px solid #999;display:block"></canvas>
       <div style="height:800px">spacer so the board can scroll away</div>
       <style>
         body { margin: 0; font-family: system-ui; }
         #log { position: fixed; right: 6px; top: 6px; width: 180px; background:#111; color:#0f0;
                font:10px monospace; z-index: 99; max-height: 180px; overflow:auto; }
       </style>
       <script>
         window.mark = (m) => { document.getElementById('log').textContent += m + '\\n'; };
         window.getLog = () => document.getElementById('log').textContent.trim().split('\\n').filter(Boolean);

         const board = document.getElementById('board');
         const ctx = board.getContext('2d');
         const mini = document.getElementById('mini');
         const mctx = mini.getContext('2d');
         let tool = 'pen', drawing = false, shapes = [], stroke = [];

         window.getShapes = () => shapes;
         window.setTool = (t) => { tool = t; document.getElementById('status').textContent = 'tool: ' + t; };
         window.clearBoard = () => { shapes = []; paint(); };

         function paint() {
           ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, board.width, board.height);
           ctx.strokeStyle = '#000'; ctx.lineWidth = 2;
           for (const s of shapes) {
             if (s.kind === 'rect') ctx.strokeRect(s.x, s.y, s.w, s.h);
             if (s.kind === 'stroke') {
               ctx.beginPath();
               s.pts.forEach((p, i) => i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y));
               ctx.stroke();
             }
           }
         }
         const at = (e) => {
           const r = board.getBoundingClientRect();
           return { x: Math.round(e.clientX - r.left), y: Math.round(e.clientY - r.top) };
         };
         board.addEventListener('pointerdown', (e) => {
           const p = at(e);
           drawing = true;
           // Capture keeps a drag that leaves the canvas alive to pointerup.
           board.setPointerCapture(e.pointerId);
           if (tool === 'erase') { shapes = []; paint(); window.mark('erased'); return; }
           if (tool === 'rect') shapes.push({ kind: 'rect', x: p.x, y: p.y, w: 0, h: 0 });
           if (tool === 'pen') { stroke = [{ kind: 'stroke', pts: [p] }]; shapes.push(stroke[0]); }
           window.mark('down:' + p.x + ',' + p.y);
         });
         board.addEventListener('pointermove', (e) => {
           if (!drawing) return;
           const p = at(e);
           if (tool === 'pen') stroke[0].pts.push(p);
           if (tool === 'rect') { const s = shapes[shapes.length - 1]; s.w = p.x - s.x; s.h = p.y - s.y; }
           paint();
         });
         board.addEventListener('pointerup', () => {
           if (!drawing) return;
           drawing = false;
           window.mark('up');
           mctx.fillStyle = '#eee'; mctx.fillRect(0, 0, mini.width, mini.height);
           mctx.strokeStyle = '#c00';
           for (const s of shapes) if (s.kind === 'rect') mctx.strokeRect(s.x / 3, s.y / 3, s.w / 3, s.h / 3);
           window.mark('shape-count:' + shapes.length);
         });
         paint();
       </script>`,
    ),
  // A sign-in flow: the protected route redirects, the form posts, the cookie
  // decides. This is the shape every logged-in site has.
  "/auth/protected": ({ headers }) => {
    const authed = String(headers.cookie || "").includes("session=valid");
    if (!authed) return { status: 302, headers: { location: "/auth/login" } };
    return page(`<h1>Protected area</h1>
      <p id="welcome">Welcome back, alice</p>
      <button id="act" onclick="document.getElementById('out').textContent='acted'">Do the thing</button>
      <p id="out">idle</p>`);
  },
  "/auth/signout": () => ({ status: 302, headers: { "set-cookie": "session=; Path=/; Max-Age=0", location: "/auth/login" } }),
  "/status/404": () => ({ status: 404, body: "<h1>custom not found</h1>" }),
  "/status/500": () => ({ status: 500, body: "<h1>custom server error</h1>" }),
  "/status/bare404": () => ({ status: 404, body: "" }),
  "/status/bare500": () => ({ status: 500, body: "" }),
  "/status/ok": () => ({ status: 200, headers: { "content-type": "application/json" }, body: '{"hello":"world"}' }),
  "/auth/login": ({ method, body, url }) => {
    if (method === "POST") {
      const form = new URLSearchParams(body);
      const ok = form.get("username") === "alice" && form.get("password") === "s3cret";
      return ok
        ? { status: 302, headers: { "set-cookie": "session=valid; Path=/; Max-Age=86400; HttpOnly", location: "/auth/protected" } }
        : { status: 302, headers: { location: "/auth/login?error=1" } };
    }
    return page(`<h1>Sign in</h1>
      <form id="f" method="post" action="/auth/login">
        <label for="u">Username</label><input id="u" name="username" autocomplete="username">
        <label for="p">Password</label><input id="p" name="password" type="password">
        <button type="submit">Sign in</button>
        ${url.searchParams.get("error") ? '<p id="error">Wrong username or password</p>' : ""}
      </form>`);
  },
};

async function startFixture() {
  // A route returns HTML, or `{ status, headers, body }` when it needs a
  // redirect or a cookie. Reading the request body is opt-in per route.
  const server = createServer(async (request, response) => {
    const url = new URL(request.url || "/", "http://127.0.0.1");
    const route = ROUTES[url.pathname];
    if (!route) {
      response.writeHead(404, { "content-type": "text/plain" });
      response.end("not found");
      return;
    }
    let body = "";
    if (request.method === "POST") {
      for await (const chunk of request) body += chunk;
    }
    const result = route({ url, method: request.method, body, headers: request.headers });
    if (result && typeof result === "object") {
      response.writeHead(result.status || 200, {
        "content-type": "text/html; charset=utf-8",
        ...(result.headers || {}),
      });
      response.end(result.body || "");
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(result);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
      }),
  };
}

// ---------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertIncludes(text, needle, message) {
  assert(String(text).includes(needle), `${message}: expected to include ${JSON.stringify(needle)}`);
}

/** Body of the script that runs inside the port. `base` and `workDir` are bound. */
function casesSource() {
  return `
const results = [];
async function run(name, body) {
  const started = Date.now();
  try {
    await body();
    results.push({ name, status: "pass", ms: Date.now() - started });
  } catch (error) {
    results.push({ name, status: "fail", ms: Date.now() - started, reason: String(error && error.message || error).slice(0, 300) });
  }
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}
function assertIncludes(text, needle, message) {
  assert(String(text).includes(needle), message + ": expected to include " + JSON.stringify(needle) + ", got " + JSON.stringify(String(text).slice(0, 200)));
}
function assertEqual(left, right, message) {
  assert(left === right, message + ": expected " + JSON.stringify(right) + ", got " + JSON.stringify(left));
}
async function withSpace(name, body) {
  const task = await taskSpace(name + " " + Date.now() + " " + Math.random().toString(36).slice(2));
  try {
    return await body(task);
  } finally {
    await task.finish({ keep: [] }).catch(() => {});
  }
}

// 1. A shadow root inside a same-process frame.
await run("shadow root inside a frame", () => withSpace("combo shadow", async (task) => {
  const page = task.page("p1");
  await page.goto(base + "/frames");
  await page.waitForTimeout(600);
  const snapshot = await page.snapshot({ scope: "full_page", includeStableLocator: false });
  assertIncludes(snapshot, "Shadow in frame", "the frame's shadow content is captured");
  assertIncludes(snapshot, "Frame marker", "the plain frame's content is captured");
  const line = snapshot.split(String.fromCharCode(10)).find((entry) => entry.includes("Shadow in frame") && entry.includes("[ref="));
  assert(line, "the shadow button has a ref");
  const ref = "@" + line.match(/ref=([0-9]+)/)[1];
  await page.click(ref);
  await page.waitForTimeout(200);
}));

// 2. Two levels of nested frames.
await run("nested frames", () => withSpace("combo nested", async (task) => {
  const page = task.page("p1");
  await page.goto(base + "/nested");
  await page.waitForTimeout(700);
  const snapshot = await page.snapshot({ scope: "full_page", includeStableLocator: false });
  assertIncludes(snapshot, "Nested outer marker", "the outer frame is captured");
  assertIncludes(snapshot, "Nested inner marker", "the inner frame is captured");
}));

// 3. A popup opened from inside a worker.
await run("popup from a worker", () => withSpace("combo worker", async (task) => {
  const page = task.page("p1");
  await page.goto(base + "/");
  const pending = page.waitForEvent("popup", { timeout: 8000 });
  await page.click("#worker-popup");
  const popup = await pending;
  assert(popup && popup.label, "the worker's popup is returned as a page");
  assertIncludes(await popup.url(), "via=worker", "the popup is the worker's window");
}));

// 4. A popup that arrives after the action returns.
await run("delayed popup", () => withSpace("combo delayed", async (task) => {
  const page = task.page("p1");
  await page.goto(base + "/");
  const pending = page.waitForEvent("popup", { timeout: 8000 });
  const receipt = await page.click("#delayed-popup");
  assertEqual(receipt && receipt.popups ? receipt.popups.length : 0, 0, "the popup opens after the receipt");
  const popup = await pending;
  assertIncludes(await popup.url(), "via=delayed", "the delayed popup is the one that opened");
}));

// 5. An upload whose change handler raises a confirm dialog.
await run("upload raises a dialog", () => withSpace("combo upload", async (task) => {
  const page = task.page("p1");
  await page.goto(base + "/");
  await page.setInputFiles("#upload", [workDir + "/combo-upload.txt"]);
  await page.waitForTimeout(500);
  await page.acceptDialog();
  await page.waitForTimeout(300);
  assertEqual(await page.evaluate("document.getElementById('upload-out').textContent"), "confirmed", "the dialog was accepted");
}));

// 6. The viewport scope really excludes below-the-fold content, and scrolling brings it back.
await run("viewport scope and scrolling", () => withSpace("combo scroll", async (task) => {
  const page = task.page("p1");
  await page.goto(base + "/long");
  await page.waitForTimeout(400);
  const atTop = await page.snapshot({ includeStableLocator: false });
  assertIncludes(atTop, "Top marker", "the top is in the viewport");
  assert(!atTop.includes("Bottom marker"), "the bottom is outside the viewport");
  const full = await page.snapshot({ scope: "full_page", includeStableLocator: false });
  assertIncludes(full, "Bottom marker", "full_page reaches the bottom");
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await page.waitForTimeout(400);
  const atBottom = await page.snapshot({ includeStableLocator: false });
  assertIncludes(atBottom, "Bottom marker", "scrolling brings the bottom into the viewport");
}));

// 7. A ref from before a DOM change must not click the wrong element.
await run("stale ref after a DOM swap", () => withSpace("combo stale", async (task) => {
  const page = task.page("p1");
  await page.goto(base + "/mutating");
  await page.waitForTimeout(300);
  const before = await page.snapshot();
  const line = before.split(String.fromCharCode(10)).find((entry) => entry.includes("Slot button") && entry.includes("[ref="));
  assert(line, "the slot button has a ref");
  const ref = "@" + line.match(/ref=([0-9]+)/)[1];
  await page.evaluate(() => {
    const button = document.createElement("button");
    button.id = "danger";
    button.textContent = "Delete everything";
    button.addEventListener("click", () => {
      document.getElementById("out").textContent = "DANGER CLICKED";
    });
    document.getElementById("slot").replaceChildren(button);
  });
  await page.waitForTimeout(300);
  let threw = false;
  try {
    await page.click(ref);
  } catch (error) {
    threw = true;
  }
  await page.waitForTimeout(300);
  const outcome = await page.evaluate("document.getElementById('out').textContent");
  assertEqual(outcome, "untouched", "the stale ref did not reach a different element");
  assert(threw, "the stale ref failed loudly instead of silently clicking");
}));

// 8. Two spaces on the same origin: tabs stay separate, cookies are shared.
await run("two spaces, one browser", () => (async () => {
  const name = "combo pair " + Date.now();
  const first = await taskSpace(name + " first");
  const second = await taskSpace(name + " second");
  try {
    const firstPage = first.page("p1");
    const secondPage = second.page("p1");
    await Promise.all([
      firstPage.goto(base + "/?space=first"),
      secondPage.goto(base + "/?space=second"),
    ]);
    const firstTabs = (await first.tabs()).filter((tab) => tab.label);
    const secondTabs = (await second.tabs()).filter((tab) => tab.label);
    assertEqual(firstTabs.length, 1, "the first space sees one managed page");
    assertEqual(secondTabs.length, 1, "the second space sees one managed page");
    assertIncludes(await firstPage.url(), "space=first", "the first space kept its own page");
    assertIncludes(await secondPage.url(), "space=second", "the second space kept its own page");
    await firstPage.evaluate("document.cookie = 'comboShared=yes; path=/'");
    assertIncludes(await secondPage.evaluate("document.cookie"), "comboShared=yes", "cookies are shared across spaces, as documented");
  } finally {
    await Promise.allSettled([first.finish({ keep: [] }), second.finish({ keep: [] })]);
  }
})());

// 9. A locator-free snapshot still resolves a ref to a click.
await run("snapshotFast refs still click", () => withSpace("combo fast", async (task) => {
  const page = task.page("p1");
  await page.goto(base + "/mutating");
  await page.waitForTimeout(300);
  const fast = await snapshotFast(page);
  const line = String(fast).split(String.fromCharCode(10)).find((entry) => entry.includes("Slot button") && entry.includes("[ref="));
  assert(line, "snapshotFast printed a ref for the button");
  const ref = "@" + line.match(/ref=([0-9]+)/)[1];
  await page.click(ref);
  await page.waitForTimeout(300);
  assertEqual(await page.evaluate("window.__slotClicks || 0"), 1, "the button was clicked");
}));

// 10. A closed page's ref fails rather than reaching another page.
await run("ref from a closed page", () => withSpace("combo closed", async (task) => {
  const first = task.page("p1");
  await first.goto(base + "/");
  const extra = await task.newPage();
  await extra.goto(base + "/long");
  await extra.waitForTimeout(300);
  const snapshot = await extra.snapshot({ scope: "full_page" });
  const line = snapshot.split(String.fromCharCode(10)).find((entry) => entry.includes("Bottom marker") && entry.includes("[ref="));
  assert(line, "the extra page printed a ref");
  const ref = "@" + line.match(/ref=([0-9]+)/)[1];
  await extra.close();
  await first.goto(base + "/");
  let threw = false;
  try {
    await first.click(ref);
  } catch (error) {
    threw = true;
  }
  assert(threw, "a ref from a closed page failed loudly");
}));

// 11. Controls that hide behind a click, a hover, a portal, a frame or a shadow root.
//
// This is the case a single-site check misses: an overlay mounted in a zero-height
// portal container used to vanish from the snapshot, and its scrim then blocked
// every later click on the page, so one missing ref failed everything after it.
await run("every control shape is clickable", () => withSpace("combo controls", async (task) => {
  const page = task.page("p1");
  await page.goto(base + "/controls");
  await page.waitForFunction(() => !!window.getLog, undefined, { timeout: 10000 });
  const reset = () => page.evaluate("document.getElementById('log').textContent = ''");
  const log = () => page.evaluate("window.getLog()");
  async function step(name, body, expected) {
    await reset();
    await body();
    await page.waitForTimeout(200);
    const lines = await log();
    assert(lines.includes(expected), name + ": expected " + expected + ", log was " + JSON.stringify(lines));
  }

  await step("plain button", () => page.click('loc=role:button[name="Plain"]'), "plain");
  await reset();
  await page.click('loc=role:button[name="Disabled"]', { timeout: 2000 }).catch(() => {});
  await page.waitForTimeout(200);
  assert(!(await log()).includes("disabled-FIRED"), "a disabled button never fires");
  await step("nearby button", () => page.click('loc=role:button[name="Nearby"]'), "nearby");

  await step("modal opened from a portal", async () => {
    await page.click('loc=role:button[name="Open modal"]');
    await page.waitForFunction(() => document.getElementById("modal").style.display !== "none",
      undefined, { timeout: 5000 });
  }, "opened");

  // The regression this case exists for.
  const fast = String(await snapshotFast(page));
  const closeLine = fast.split(String.fromCharCode(10)).find((entry) => entry.includes('button "关闭"'));
  assert(closeLine, "the portal dialog's close button reached the snapshot");
  const closeRef = "@" + closeLine.match(/ref=([0-9]+)/)[1];
  await reset();
  await page.click(closeRef);
  await page.waitForFunction(() => document.getElementById("modal").style.display === "none",
    undefined, { timeout: 5000 });
  assert((await log()).includes("modal-closed"), "the close ref dismissed the dialog");

  await step("menu item", async () => {
    await page.click('loc=role:button[name="Open menu"]');
    await page.waitForFunction(() => document.getElementById("menu").classList.contains("open"),
      undefined, { timeout: 3000 });
    await page.click('text=Menu item B');
  }, "menu-b");

  await step("hover-revealed target", async () => {
    await page.hover("loc=css:#hover");
    await page.waitForTimeout(250);
    await page.click("text=Hover-only target");
  }, "hovered");

  await step("checked box unchecks", () => page.click("loc=css:#cb"), "cb:false");
  await step("radio", () => page.click('loc=css:input[value="y"]'), "radio:y");
  await step("select", () => page.selectOption("loc=css:#sel", "c"), "select:c");
  await step("aria-label only", () => page.click('loc=role:button[name="保存设置"]'), "aria");
  await step("shadow root", () => page.click('loc=role:button[name="Shadow button"]'), "shadow");
  await step("inside a frame", () => page.click('loc=role:button[name="Inside frame"]'), "iframe");

  // An obscured target must fail with a reason, never click through the cover.
  await reset();
  let obstruction = "";
  try {
    await page.click('loc=role:button[name="Covered"]', { timeout: 3000 });
  } catch (error) {
    obstruction = String(error && error.message || error);
  }
  assertIncludes(obstruction, "intercepts pointer events", "a covered button reports what blocks it");
  assert(!(await log()).includes("covered"), "the covered button did not fire");

  await step("below the fold after a scroll", async () => {
    await page.evaluate("document.getElementById('below').scrollIntoView({ block: 'center' })");
    await page.waitForTimeout(200);
    await page.click('loc=role:button[name="Below fold"]');
  }, "below");
}));

// 12. Interaction kinds beyond a click: double click, drag, wheel, keyboard, dialogs.
await run("pointer, keyboard and dialog interactions", () => withSpace("combo interactions", async (task) => {
  const page = task.page("p1");
  await page.goto(base + "/interactions");
  await page.waitForFunction(() => !!window.getLog, undefined, { timeout: 10000 });
  const reset = () => page.evaluate("document.getElementById('log').textContent = ''");
  const log = () => page.evaluate("window.getLog()");
  async function step(name, body, expected) {
    await reset();
    await body();
    await page.waitForTimeout(250);
    const lines = await log();
    assert(lines.includes(expected), name + ": expected " + expected + ", log was " + JSON.stringify(lines));
  }

  await step("double click", () => page.dblclick("loc=css:#dbl"), "dbl");
  await step("drag and drop", () => page.dragAndDrop("loc=css:#dragme", "loc=css:#drophere"), "dropped");

  await step("wheel inside a nested scroller", async () => {
    const box = await page.evaluate(() => {
      const r = document.getElementById("sb").getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    });
    await page.mouse.move(box.x, box.y);
    await page.mouse.wheel(0, 200);
  }, "scrolled:true");

  await step("tab then enter", async () => {
    await page.click("loc=css:#kb");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
  }, "entered");

  await step("fill and submit", async () => {
    await page.fill("loc=css:#q", "hello world");
    await page.press("loc=css:#q", "Enter");
  }, "submitted:hello world");

  await step("typing into contenteditable", async () => {
    await page.click("loc=css:#ce");
    await page.keyboard.type("abc");
  }, "typed:3");

  await step("range via keyboard", async () => {
    await page.focus("loc=css:#rg");
    await page.keyboard.press("ArrowRight");
  }, "range:11");

  await step("multi select", () => page.selectOption("loc=css:#multi", ["a", "c"]), "multi:a,c");
  await step("label activates its input", () => page.click("text=Click my label"), "label:true");

  await step("file input", async () => {
    await page.setInputFiles("loc=css:#up", workDir + "/combo-upload.txt");
  }, "file:1");

  // A modal dialog stalls the click that opened it, so accept it out of band.
  async function answerDialog(selector, accept, expected) {
    await reset();
    const pending = page.click(selector, { timeout: 8000 }).catch(() => "stalled");
    let info = null;
    for (let i = 0; i < 25; i += 1) {
      await page.waitForTimeout(150);
      info = await page.info();
      if (info && info.dialog) break;
    }
    assert(info && info.dialog, "a JavaScript dialog was reported by page.info()");
    await accept();
    await pending;
    await page.waitForTimeout(250);
    assert((await log()).includes(expected), expected + " was reached after handling the dialog");
  }
  await answerDialog('loc=role:button[name="Alert"]', () => page.acceptDialog(), "after-alert");
  await answerDialog('loc=role:button[name="Prompt"]', () => page.acceptDialog("typed-name"), "prompt:typed-name");

  await step("nested shadow roots", () => page.click('loc=role:button[name="Nested shadow button"]'), "nested-shadow");

  await reset();
  await page.click('loc=role:button[name="Inside disabled"]', { timeout: 2500 }).catch(() => {});
  await page.click('loc=role:button[name="Outside"]');
  await page.waitForTimeout(250);
  const fieldsetLog = await log();
  assert(fieldsetLog.includes("outside-fieldset"), "a button outside a disabled fieldset still works");
  assert(!fieldsetLog.includes("fieldset-FIRED"), "a disabled fieldset blocks its button");

  // Two identical names must be refused rather than guessed.
  let ambiguity = "";
  try {
    await page.click('loc=role:button[name="Duplicate"]', { timeout: 3000 });
  } catch (error) {
    ambiguity = String(error && error.message || error);
  }
  assertIncludes(ambiguity, "matched 2 elements", "an ambiguous name is refused with a count");

  await step("button deep in a scroll parent", async () => {
    await page.click('loc=role:button[name="Deep button"]', { timeout: 6000 });
  }, "deep-button");
}));

// 13. Content that arrives while scrolling, and a list that recycles its rows.
await run("streaming list and recycled rows", () => withSpace("combo streaming", async (task) => {
  const page = task.page("p1");
  await page.goto(base + "/streaming");
  await page.waitForFunction(() => !!window.getLog, undefined, { timeout: 10000 });
  const reset = () => page.evaluate("document.getElementById('log').textContent = ''");
  const log = () => page.evaluate("window.getLog()");
  const itemCount = () => page.evaluate("document.querySelectorAll('#items .item').length");
  const toSentinel = () =>
    page.evaluate("document.getElementById('sentinel').scrollIntoView({ block: 'center' })");

  assertEqual(await itemCount(), 10, "the first page arrives on load");

  // Appending content changes the document height, so a fixed scroll target goes
  // stale between rounds. Anchor each round on the sentinel element itself.
  await toSentinel();
  await page.waitForTimeout(500);
  assert(await itemCount() > 10, "scrolling to the sentinel loads another page");

  let hasPageThreeButton = false;
  for (let i = 0; i < 12 && !hasPageThreeButton; i += 1) {
    hasPageThreeButton = await page.evaluate(() => {
      const b = Array.from(document.querySelectorAll("button"))
        .find((x) => x.textContent === "Page three action");
      if (!b) return false;
      b.scrollIntoView({ block: "center" });
      return true;
    });
    if (!hasPageThreeButton) {
      await toSentinel();
      await page.waitForTimeout(450);
    }
  }
  assert(hasPageThreeButton, "page three eventually renders its button");
  await reset();
  await page.click('loc=role:button[name="Page three action"]', { timeout: 8000 });
  assert((await log()).includes("page3-action"), "a button created by a later page is clickable");

  for (let i = 0; i < 20; i += 1) {
    const text = await page.evaluate("document.getElementById('sentinel').textContent");
    if (text.includes("no more")) break;
    await toSentinel();
    await page.waitForTimeout(500);
  }
  assertEqual(await page.evaluate("document.getElementById('sentinel').textContent"), "no more",
    "the feed reaches its end");
  assertEqual(await itemCount(), 50, "five pages of ten items arrived");

  // The virtual list keeps only a window of rows in the DOM.
  const rows = await page.evaluate("document.querySelectorAll('.vrow').length");
  assert(rows > 0 && rows < 40, "the virtual list renders a window, not all 1000 rows, got " + rows);

  await page.evaluate(() => {
    const v = document.getElementById("vlist");
    v.scrollTop = 500 * 32 - 60;
    v.dispatchEvent(new Event("scroll"));
    v.scrollIntoView({ block: "center" });
  });
  await page.waitForTimeout(400);
  await reset();
  await page.click('loc=role:button[name="Row 500 action"]', { timeout: 8000 });
  assert((await log()).includes("row500-action"), "a row that mounted on demand is clickable");

  // A ref taken before the window recycled must fail, and must not hit a neighbour.
  const snap = String(await snapshotFast(page));
  const line = snap.split(String.fromCharCode(10)).find((x) => x.includes("Row 500 action") && x.includes("[ref="));
  assert(line, "row 500 exposes a ref");
  const staleRef = "@" + line.match(/ref=([0-9]+)/)[1];
  await page.evaluate(() => {
    const v = document.getElementById("vlist");
    v.scrollTop = 5 * 32;
    v.dispatchEvent(new Event("scroll"));
  });
  await page.waitForTimeout(400);
  await reset();
  let failure = "";
  try {
    await page.click(staleRef, { timeout: 3000 });
  } catch (error) {
    failure = String(error && error.message || error);
  }
  // Two safe failures exist: the detached node, and a ref number a newer snapshot
  // already reassigned.
  assert(/not connected|Stale ref/.test(failure), "the recycled ref fails loudly: " + failure);
  const fired = (await log()).filter((x) => x.includes("action"));
  assertEqual(fired.length, 0, "the recycled ref fired nothing");
}));

// 14. A canvas has no DOM semantics, so the whole interaction is coordinates.
await run("canvas drawing by coordinates", () => withSpace("combo canvas", async (task) => {
  const page = task.page("p1");
  await page.goto(base + "/canvas");
  await page.waitForFunction(() => !!window.getLog, undefined, { timeout: 10000 });
  const log = () => page.evaluate("window.getLog()");
  const reset = () => page.evaluate("document.getElementById('log').textContent = ''");
  const box = () => page.evaluate(() => {
    const r = document.getElementById("board").getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  });

  // The snapshot names the element but carries none of its content.
  const snap = String(await snapshotFast(page));
  assert(snap.includes("canvas"), "the canvas is addressable in the snapshot");
  assert(snap.includes('button "Pen"'), "its toolbar still has semantic controls");

  await page.click('loc=role:button[name="Rect"]');
  const b = await box();
  await page.mouse.move(Math.round(b.x + 40), Math.round(b.y + 30));
  await page.mouse.down();
  for (let i = 1; i <= 6; i += 1) {
    await page.mouse.move(Math.round(b.x + 40 + i * 20), Math.round(b.y + 30 + i * 10));
    await page.waitForTimeout(30);
  }
  await page.mouse.up();
  await page.waitForTimeout(200);

  const painted = await page.evaluate(() => {
    const c = document.getElementById("board");
    const d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data;
    let dark = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] < 128) dark += 1;
    return { dark, shapes: window.getShapes().length, kinds: window.getShapes().map((s) => s.kind) };
  });
  assert(painted.shapes > 0, "the drag created a shape");
  assert(painted.dark > 100, "the bitmap actually changed, dark pixels: " + painted.dark);

  // A freehand stroke records one point per move, which proves the moves landed.
  await page.click('loc=role:button[name="Pen"]');
  await page.mouse.move(Math.round(b.x + 300), Math.round(b.y + 180));
  await page.mouse.down();
  for (let i = 1; i <= 10; i += 1) {
    await page.mouse.move(Math.round(b.x + 300 - i * 8), Math.round(b.y + 180 - i * 6));
    await page.waitForTimeout(20);
  }
  await page.mouse.up();
  const points = await page.evaluate(() => {
    const strokes = window.getShapes().filter((s) => s.kind === "stroke");
    return strokes.length ? strokes[strokes.length - 1].pts.length : 0;
  });
  assert(points > 3, "the freehand stroke kept its points, got " + points);

  // Dragging past the canvas edge must still finish rather than hang.
  await page.click('loc=role:button[name="Rect"]');
  await reset();
  await page.mouse.move(Math.round(b.x + 20), Math.round(b.y + 20));
  await page.mouse.down();
  await page.mouse.move(Math.round(b.x + b.w + 120), Math.round(b.y + b.h + 80));
  await page.waitForTimeout(100);
  await page.mouse.up();
  await page.waitForTimeout(200);
  assert((await log()).includes("up"), "a drag past the edge still completes");

  // Erase clears everything.
  await page.click('loc=role:button[name="Erase"]');
  await page.mouse.click(Math.round(b.x + 100), Math.round(b.y + 100));
  await page.waitForTimeout(200);
  assertEqual(await page.evaluate("window.getShapes().length"), 0, "erase cleared the board");

  // Drawing still lands correctly once the page has scrolled.
  await page.evaluate("window.scrollTo(0, 200)");
  await page.waitForTimeout(300);
  const scrolled = await box();
  await page.click('loc=role:button[name="Pen"]');
  await page.mouse.move(Math.round(scrolled.x + 100), Math.round(scrolled.y + scrolled.h - 30));
  await page.mouse.down();
  await page.mouse.move(Math.round(scrolled.x + 160), Math.round(scrolled.y + scrolled.h - 50));
  await page.mouse.up();
  await page.waitForTimeout(200);
  const afterScroll = await page.evaluate(() => window.getShapes().filter((s) => s.kind === "stroke").length);
  assert(afterScroll > 0, "a stroke drawn after scrolling registered");
}));

// 15. A signed-in flow: redirect, form post, cookie, protected content.
await run("signed-in flow end to end", () => withSpace("combo auth", async (task) => {
  const page = task.page("p1");

  // The cookie is HttpOnly and scoped to this origin, so sign out on the server.
  await page.goto(base + "/auth/signout");
  await page.goto(base + "/auth/protected");
  assertEqual(await page.evaluate("location.pathname"), "/auth/login",
    "a protected route redirects to the form");

  const form = String(await snapshotFast(page));
  assert(form.includes('button "Sign in"'), "the form exposes its submit control");
  assert(/textbox/.test(form), "the form exposes its fields");

  // A wrong password must come back to the form with the error, not sign in.
  await page.fill("loc=css:#u", "alice");
  await page.fill("loc=css:#p", "wrong");
  await page.click('loc=role:button[name="Sign in"]');
  await page.waitForFunction(() => location.search.includes("error"), undefined, { timeout: 15000 });
  assert(await page.evaluate("!!document.getElementById('error')"), "the server rejected the password");

  await page.fill("loc=css:#u", "alice");
  await page.fill("loc=css:#p", "s3cret");
  await page.click('loc=role:button[name="Sign in"]');
  await page.waitForFunction(() => location.pathname === "/auth/protected", undefined, { timeout: 15000 });
  assert(await page.evaluate("!!document.getElementById('welcome')"), "the protected content rendered");

  await page.click('loc=role:button[name="Do the thing"]');
  await page.waitForTimeout(200);
  assertEqual(await page.evaluate("document.getElementById('out').textContent"), "acted",
    "the protected action ran");

  // Cookies live in the shared profile, so a second space arrives signed in.
  const second = await taskSpace("combo auth second " + Date.now());
  try {
    const p2 = await second.newPage();
    await p2.goto(base + "/auth/protected");
    assertEqual(await p2.evaluate("location.pathname"), "/auth/protected",
      "the session carries into a new task space");
  } finally {
    await second.finish({ keep: [] }).catch(() => {});
  }
}));

// 16. An error status replaces the page, and page.fetch is what keeps the status.
await run("error status keeps its code only through fetch", () => withSpace("combo status", async (task) => {
  const page = task.page("p1");

  // A bare status has no body for Chromium to render, so it swaps in its own page.
  for (const code of ["bare404", "bare500"]) {
    let failure = "";
    try {
      await page.goto(base + "/status/" + code);
    } catch (error) {
      failure = String(error && error.message || error);
    }
    assert(/HTTP_RESPONSE_CODE/.test(failure), code + " failed loudly: " + failure);
  }

  // With a body, the same status is an ordinary page that paints normally.
  for (const [code, marker] of [["404", "custom not found"], ["500", "custom server error"]]) {
    await page.goto(base + "/status/" + code);
    const body = await page.evaluate("document.body.innerText");
    assert(body.includes(marker), code + " with a body renders the server page, got " + JSON.stringify(body.slice(0, 60)));
  }

  const res = await page.fetch(base + "/status/bare404");
  assertEqual(res.status, 404, "fetch reports the real status of a bare 404");
  assertEqual(res.ok, false, "fetch marks it not ok");

  const withBody = await page.fetch(base + "/status/404");
  assert(String(withBody.body).includes("custom not found"), "fetch keeps the server's body");

  const ok = await page.fetch(base + "/status/ok");
  assertEqual(ok.status, 200, "a 200 keeps its status");
  assert(String(ok.body).includes("hello"), "a 200 keeps its body");

  // The page is still usable after the failed navigations.
  await page.goto(base + "/canvas");
  assertEqual(await page.evaluate("document.title"), "Combo fixture", "the page recovered");
}));

cliLog(JSON.stringify({ cases: results }));
`;
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

function runCli(source) {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [join(root, "bin", "ego-browser.mjs")],
      { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env } },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => child.kill(), 240000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(source);
  });
}

async function main() {
  await mkdir(workDir, { recursive: true });
  await writeFile(join(workDir, "combo-upload.txt"), "combo upload fixture\n", "utf8");

  const fixture = await startFixture();
  process.stdout.write(`fixture: ${fixture.base}\n`);

  const source = casesSource()
    .replace("const results = [];", `const base = ${JSON.stringify(fixture.base)};\nconst workDir = ${JSON.stringify(workDir.replace(/\\/g, "/"))};\nconst results = [];`)

  const run = await runCli(source);
  await fixture.close();

  let parsed = null;
  for (const line of run.stdout.split("\n")) {
    try {
      const value = JSON.parse(line);
      if (value && Array.isArray(value.cases)) parsed = value;
    } catch {
      // Not the result line.
    }
  }

  if (!parsed) {
    process.stdout.write("\nno result line. stdout:\n" + run.stdout.slice(-2000) + "\nstderr:\n" + run.stderr.slice(-2000) + "\n");
    process.exitCode = 1;
    return;
  }

  const failed = [];
  for (const entry of parsed.cases) {
    const label = entry.status === "pass" ? "PASS" : "FAIL";
    process.stdout.write(`${label}  ${entry.name.padEnd(34)} ${String(entry.ms).padStart(5)}ms${entry.reason ? "  " + entry.reason : ""}\n`);
    if (entry.status !== "pass") failed.push(entry);
  }
  process.stdout.write(`\n${parsed.cases.length - failed.length}/${parsed.cases.length} combination cases passed\n`);
  process.exitCode = failed.length === 0 ? 0 : 1;
}

await main();

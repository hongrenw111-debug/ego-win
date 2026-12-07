import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { findBrowserBinary } from "../src/chrome.mjs";
import { createCursor, isCursorOverlayEnabled } from "../src/cursor.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(here);

function runCli(args, { input = "", env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(root, "bin", "ego-browser.mjs"), ...args], {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(input);
  });
}

async function unusedPort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("isCursorOverlayEnabled defaults off in headless and on in headed unless overridden", () => {
  assert.equal(isCursorOverlayEnabled({ headless: true, env: {} }), false);
  assert.equal(isCursorOverlayEnabled({ headless: true, env: { EGO_WIN_CURSOR: "1" } }), true);
  assert.equal(isCursorOverlayEnabled({ headless: true, env: { EGO_WIN_CURSOR: "0" } }), false);

  assert.equal(isCursorOverlayEnabled({ headless: false, env: {} }), true);
  assert.equal(isCursorOverlayEnabled({ headless: false, env: { EGO_WIN_CURSOR: "0" } }), false);
  assert.equal(isCursorOverlayEnabled({ headless: false, env: { EGO_WIN_CURSOR: "1" } }), true);
});

test("cursor overlay sets aria-hidden=true and detaches CDP sessions on invalidate", async () => {
  let seq = 0;
  const calls = [];
  const evalExpressions = [];
  const cdp = {
    async attach(targetId) {
      const sessionId = `cursor-session-${++seq}`;
      calls.push({ method: "attach", targetId, sessionId });
      return sessionId;
    },
    async call(method, params, options) {
      calls.push({ method, params, options });
      if (method === "Runtime.evaluate") evalExpressions.push(params.expression);
      return {};
    },
  };

  const cursor = createCursor({ cdp, isEnabled: () => true });
  await cursor.watch("tab-1");
  await cursor.setState("tab-2", "Clicking element");

  assert.ok(evalExpressions.length >= 2);
  assert.match(evalExpressions[0], /aria-hidden["'],\s*["']true["']/);

  await cursor.invalidate("tab-1");
  assert.deepEqual(
    calls.filter((c) => c.method === "Target.detachFromTarget").map((c) => c.params.sessionId),
    ["cursor-session-1"],
  );

  await cursor.invalidate();
  assert.deepEqual(
    calls.filter((c) => c.method === "Target.detachFromTarget").map((c) => c.params.sessionId),
    ["cursor-session-1", "cursor-session-2"],
  );
});

test("headless click + snapshot never injects Clicking element badge (default off and cursor=1 aria-hidden)", async (t) => {
  if (!findBrowserBinary()) {
    t.skip("no Chromium binary installed");
    return;
  }

  const server = createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(
      "<!doctype html><html><body><button id=\"go\" onclick=\"this.textContent='Done'\">Go</button></body></html>",
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port: httpPort } = server.address();
  const cdpPort = await unusedPort();
  const dir = await mkdtemp(join(tmpdir(), "ego-win-cursor-live-"));

  const baseEnv = {
    ...process.env,
    EGO_WIN_PORT: String(cdpPort),
    EGO_WIN_DATA_DIR: dir,
    EGO_WIN_PROFILE_DIR: join(dir, "profile"),
    EGO_BROWSER_STATE_DIR: join(dir, "state"),
  };
  delete baseEnv.EGO_WIN_HEADED;
  delete baseEnv.EGO_WIN_CURSOR;

  const script = `
    const task = await taskSpace("cursor-regression");
    const page = task.page("p1");
    await page.goto("http://127.0.0.1:${httpPort}/");
    await page.click("loc=css:#go");
    const overlayAria = await page.evaluate(() => {
      const el = document.getElementById("__ego_win_overlay");
      return el ? el.getAttribute("aria-hidden") : null;
    });
    const snap = await page.snapshot();
    console.log(JSON.stringify({
      overlayAria,
      hasBadgeInSnap: snap.includes("Clicking element"),
      hasDone: snap.includes("Done"),
    }));
    await task.finish({ keep: [] });
  `;

  try {
    const defaultRun = await runCli([], { input: script, env: baseEnv });
    assert.equal(defaultRun.status, 0, defaultRun.stderr);
    const defaultOut = JSON.parse(defaultRun.stdout.trim().split(/\r?\n/).pop());
    assert.equal(defaultOut.overlayAria, null);
    assert.equal(defaultOut.hasBadgeInSnap, false);
    assert.equal(defaultOut.hasDone, true);

    const optInRun = await runCli([], {
      input: script,
      env: { ...baseEnv, EGO_WIN_CURSOR: "1" },
    });
    assert.equal(optInRun.status, 0, optInRun.stderr);
    const optInOut = JSON.parse(optInRun.stdout.trim().split(/\r?\n/).pop());
    assert.equal(optInOut.overlayAria, "true");
    assert.equal(optInOut.hasBadgeInSnap, false);
    assert.equal(optInOut.hasDone, true);
  } finally {
    await runCli(["--stop"], { env: baseEnv });
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
});

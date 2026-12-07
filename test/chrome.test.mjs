import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  defaultPorts,
  ensureBrowser,
  findBrowserBinary,
  probeEndpoint,
} from "../src/chrome.mjs";

async function withEnv(overrides, body) {
  const previous = {};
  for (const [key, value] of Object.entries(overrides)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await body();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function withHttpServer(handler, body) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    return await body(port);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function unusedPort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("defaultPorts validates EGO_WIN_PORT strictly within 1..65535", async () => {
  await withEnv({ EGO_WIN_PORT: undefined }, () => {
    assert.deepEqual(defaultPorts(), [9333, 9222, 9223]);
  });
  await withEnv({ EGO_WIN_PORT: "9335" }, () => {
    assert.deepEqual(defaultPorts(), [9335]);
  });
  for (const invalid of ["0", "65536", "-1", "abc", "9333.5"]) {
    await withEnv({ EGO_WIN_PORT: invalid }, () => {
      assert.throws(() => defaultPorts(), /invalid EGO_WIN_PORT/);
    });
  }
});

test("findBrowserBinary rejects a missing EGO_WIN_CHROME override", async () => {
  const missing = join(tmpdir(), `ego-win-missing-${Date.now()}.exe`);
  await withEnv({ EGO_WIN_CHROME: missing }, () => {
    assert.throws(() => findBrowserBinary(), /does not exist/);
  });
  await withEnv({ EGO_WIN_CHROME: process.execPath }, () => {
    assert.equal(findBrowserBinary(), process.execPath);
  });
});

test("resolveProfileDir normalizes relative EGO_WIN_PROFILE_DIR to an absolute path", async () => {
  const { isAbsolute } = await import("node:path");
  const { resolveProfileDir } = await import("../src/paths.mjs");
  await withEnv({ EGO_WIN_PROFILE_DIR: ".ego-run/rel-profile" }, () => {
    const resolved = resolveProfileDir();
    assert.equal(isAbsolute(resolved), true);
    assert.ok(resolved.endsWith(join(".ego-run", "rel-profile")));
  });
});

test("probeEndpoint parses /json/version and ignores bad ports or responses", async () => {
  assert.equal(await probeEndpoint(0), null);
  assert.equal(await probeEndpoint("bad"), null);

  await withHttpServer(
    (req, res) => {
      if (req.url === "/json/version") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            Browser: "Chrome/130.0",
            webSocketDebuggerUrl: "ws://127.0.0.1:9999/devtools/browser/test",
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    },
    async (port) => {
      const info = await probeEndpoint(port);
      assert.deepEqual(info, {
        port,
        wsUrl: "ws://127.0.0.1:9999/devtools/browser/test",
        browser: "Chrome/130.0",
      });
    },
  );
});

test("ensureBrowser attaches to a live endpoint without spawning", async () => {
  await withHttpServer(
    (req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          Browser: "Chrome/130.0",
          webSocketDebuggerUrl: "ws://127.0.0.1:9999/devtools/browser/live",
        }),
      );
    },
    async (port) => {
      const result = await ensureBrowser({ port });
      assert.equal(result.port, port);
      assert.equal(result.started, false);
      assert.equal(result.wsUrl, "ws://127.0.0.1:9999/devtools/browser/live");
    },
  );
});

test("ensureBrowser fails fast when spawned process exits early", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ego-win-chrome-exit-"));
  const port = await unusedPort();
  try {
    const start = Date.now();
    await withEnv(
      {
        EGO_WIN_CHROME: process.execPath,
        EGO_WIN_DATA_DIR: dir,
        EGO_WIN_PROFILE_DIR: join(dir, "profile"),
      },
      async () => {
        await assert.rejects(() => ensureBrowser({ port }), /exited early/);
      },
    );
    assert.ok(Date.now() - start < 5000, "should fail fast rather than waiting 25s");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ensureBrowser catches sync and async spawn errors cleanly without crashing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ego-win-chrome-err-"));
  const notExecutable = join(dir, "not-a-binary.txt");
  const corruptExe = join(dir, "corrupt.exe");
  await writeFile(notExecutable, "plain text", "utf8");
  await writeFile(corruptExe, "not a PE executable", "utf8");
  const port = await unusedPort();
  try {
    for (const badBinary of [notExecutable, corruptExe]) {
      const start = Date.now();
      await withEnv(
        {
          EGO_WIN_CHROME: badBinary,
          EGO_WIN_DATA_DIR: dir,
          EGO_WIN_PROFILE_DIR: join(dir, "profile"),
        },
        async () => {
          await assert.rejects(() => ensureBrowser({ port }), /failed to launch browser/);
        },
      );
      assert.ok(Date.now() - start < 5000, `should fail fast on ${badBinary}`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ensureBrowser does not record dead PID or claim started when child exits while another browser responds", async () => {
  const { readOwnedBrowser } = await import("../src/ownership.mjs");
  const dir = await mkdtemp(join(tmpdir(), "ego-win-chrome-deadpid-"));
  let hits = 0;
  try {
    await withHttpServer(
      (req, res) => {
        hits += 1;
        if (hits === 1) {
          res.writeHead(503);
          res.end();
          return;
        }
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              Browser: "Chrome/130.0",
              webSocketDebuggerUrl: "ws://127.0.0.1:1/devtools/browser/raced-live",
            }),
          );
        }, 250);
      },
      async (port) => {
        await withEnv(
          {
            EGO_WIN_CHROME: process.execPath,
            EGO_WIN_DATA_DIR: dir,
            EGO_BROWSER_STATE_DIR: join(dir, "state"),
            EGO_WIN_PROFILE_DIR: join(dir, "profile"),
            EGO_WIN_PORT: "9335",
          },
          async () => {
            const result = await ensureBrowser({ port });
            assert.equal(result.started, false);
            assert.equal(result.pid, undefined);
            assert.equal(result.wsUrl, "ws://127.0.0.1:1/devtools/browser/raced-live");
            assert.equal(await readOwnedBrowser(port), null);
            assert.equal(await readOwnedBrowser(9335), null);
          },
        );
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ensureBrowser handles fast 503->200 race without claiming ownership of a dying child", async () => {
  const { readOwnedBrowser } = await import("../src/ownership.mjs");
  const dir = await mkdtemp(join(tmpdir(), "ego-win-chrome-fastrace-"));
  try {
    for (let trial = 0; trial < 3; trial += 1) {
      let hits = 0;
      await withHttpServer(
        (req, res) => {
          hits += 1;
          if (hits === 1) {
            res.writeHead(503);
            res.end();
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              Browser: "Chrome/130.0",
              webSocketDebuggerUrl: `ws://127.0.0.1:1/devtools/browser/fast-${trial}`,
            }),
          );
        },
        async (port) => {
          await withEnv(
            {
              EGO_WIN_CHROME: process.execPath,
              EGO_WIN_DATA_DIR: dir,
              EGO_BROWSER_STATE_DIR: join(dir, `state-${trial}`),
              EGO_WIN_PROFILE_DIR: join(dir, `profile-${trial}`),
              EGO_WIN_PORT: undefined,
            },
            async () => {
              const result = await ensureBrowser({ port });
              assert.equal(result.started, false);
              assert.equal(result.pid, undefined);
              assert.equal(result.wsUrl, `ws://127.0.0.1:1/devtools/browser/fast-${trial}`);
              assert.equal(await readOwnedBrowser(port), null);
            },
          );
        },
      );
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ensureBrowser records ownership under requested port rather than unrelated EGO_WIN_PORT", async (t) => {
  const browser = findBrowserBinary();
  if (!browser) {
    t.skip("no Chromium binary installed");
    return;
  }
  const { readOwnedBrowser } = await import("../src/ownership.mjs");
  const { connectCdp } = await import("../src/transport.mjs");
  const dir = await mkdtemp(join(tmpdir(), "ego-win-chrome-port-"));
  const port = await unusedPort();
  let launched = null;
  try {
    await withEnv(
      {
        EGO_WIN_CHROME: undefined,
        EGO_WIN_DATA_DIR: dir,
        EGO_BROWSER_STATE_DIR: join(dir, "state"),
        EGO_WIN_PROFILE_DIR: join(dir, "profile"),
        EGO_WIN_PORT: "9335",
      },
      async () => {
        launched = await ensureBrowser({ port, headless: true });
        assert.equal(launched.started, true);
        assert.equal(launched.port, port);
        const owned = await readOwnedBrowser(port);
        assert.equal(owned?.port, port);
        assert.equal(owned?.pid, launched.pid);
        assert.equal(owned?.wsUrl, launched.wsUrl);
        assert.equal(await readOwnedBrowser(9335), null);
      },
    );
  } finally {
    if (launched?.wsUrl) {
      const cdp = await connectCdp(launched.wsUrl).catch(() => null);
      if (cdp) {
        await cdp.call("Browser.close").catch(() => {});
        cdp.close();
      }
    }
    if (launched?.pid) {
      try {
        process.kill(launched.pid);
      } catch {}
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("concurrent ensureBrowser calls on the same cold port serialize launch via file lock", async (t) => {
  const browser = findBrowserBinary();
  if (!browser) {
    t.skip("no Chromium binary installed");
    return;
  }
  const { connectCdp } = await import("../src/transport.mjs");
  const dir = await mkdtemp(join(tmpdir(), "ego-win-chrome-lock-"));
  const port = await unusedPort();
  let results = [];
  try {
    await withEnv(
      {
        EGO_WIN_CHROME: undefined,
        EGO_WIN_DATA_DIR: dir,
        EGO_BROWSER_STATE_DIR: join(dir, "state"),
        EGO_WIN_PROFILE_DIR: join(dir, "profile"),
        EGO_WIN_PORT: String(port),
      },
      async () => {
        results = await Promise.all([
          ensureBrowser({ port, headless: true }),
          ensureBrowser({ port, headless: true }),
        ]);
        const startedCount = results.filter((r) => r.started === true).length;
        const attachedCount = results.filter((r) => r.started === false).length;
        assert.equal(startedCount, 1);
        assert.equal(attachedCount, 1);
        assert.equal(results[0].wsUrl, results[1].wsUrl);
      },
    );
  } finally {
    const wsUrl = results.find((r) => r?.wsUrl)?.wsUrl;
    if (wsUrl) {
      const cdp = await connectCdp(wsUrl).catch(() => null);
      if (cdp) {
        await cdp.call("Browser.close").catch(() => {});
        cdp.close();
      }
    }
    for (const r of results) {
      if (r?.pid) {
        try {
          process.kill(r.pid);
        } catch {}
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
});

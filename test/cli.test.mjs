import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { extractConnectPort, main, parseConnectPort, resolveOwnedRecord } from "../src/cli.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(here);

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

async function captureOutput(fn) {
  let stdout = "";
  let stderr = "";
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  process.stdout.write = (chunk) => {
    stdout += String(chunk);
    return true;
  };
  process.stderr.write = (chunk) => {
    stderr += String(chunk);
    return true;
  };
  try {
    const code = await fn();
    return { code, stdout, stderr };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

test("parseConnectPort accepts valid ports and URLs and rejects invalid values", () => {
  assert.equal(parseConnectPort("9335"), 9335);
  assert.equal(parseConnectPort("http://127.0.0.1:9335"), 9335);
  assert.equal(parseConnectPort("http://localhost:9335/json/version"), 9335);
  assert.equal(parseConnectPort("ws://127.0.0.1:9336/devtools/browser/abc"), 9336);
  assert.equal(parseConnectPort("127.0.0.1:9337"), 9337);
  assert.equal(parseConnectPort("http://127.0.0.1:80"), 80);
  assert.equal(parseConnectPort("ws://127.0.0.1:80/devtools/browser/abc"), 80);
  assert.equal(parseConnectPort("https://127.0.0.1:443"), 443);
  assert.equal(parseConnectPort("wss://127.0.0.1:443/devtools/browser/abc"), 443);
  assert.equal(parseConnectPort("127.0.0.1:80"), 80);
  assert.equal(parseConnectPort("[::1]:80"), 80);
  assert.equal(parseConnectPort("http://[::1]:443/json/version"), 443);

  for (const bad of [
    "",
    "0",
    "65536",
    "-1",
    "abc",
    "http://127.0.0.1",
    "https://127.0.0.1",
    "ws://127.0.0.1",
    "wss://127.0.0.1",
    "http://[::1]",
    "http://user:80@127.0.0.1",
    "http://127.0.0.1/path:80",
    "http://127.0.0.1:70000",
    "ftp://127.0.0.1:9335",
  ]) {
    assert.throws(() => parseConnectPort(bad), (error) => error?.userFacing === true);
  }
});

test("extractConnectPort supports --connect, -c, --connect=, and -c= forms", () => {
  assert.equal(extractConnectPort(["--status"]), null);
  assert.equal(extractConnectPort(["-config"]), null);
  assert.equal(extractConnectPort(["--connect", "9335", "--status"]), 9335);
  assert.equal(extractConnectPort(["-c", "http://127.0.0.1:9336"]), 9336);
  assert.equal(extractConnectPort(["--connect=9337"]), 9337);
  assert.equal(extractConnectPort(["-c=9333"]), 9333);
  assert.equal(extractConnectPort(["-c=http://127.0.0.1:80"]), 80);
  assert.throws(() => extractConnectPort(["--connect"]), (error) => error?.userFacing === true);
  assert.throws(() => extractConnectPort(["-c="]), (error) => error?.userFacing === true);
  assert.throws(() => extractConnectPort(["-c=-1"]), (error) => error?.userFacing === true);
  assert.throws(
    () => extractConnectPort(["--connect", "--status"]),
    (error) => error?.userFacing === true,
  );
});

test("--status and --stop respect --connect and do not eagerly import the SDK", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ego-win-cli-"));
  const prevSdk = process.env.EGO_WIN_SDK;
  const prevState = process.env.EGO_BROWSER_STATE_DIR;
  process.env.EGO_WIN_SDK = join(dir, "nonexistent-sdk.mjs");
  process.env.EGO_BROWSER_STATE_DIR = dir;
  try {
    await withHttpServer(
      (req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            Browser: "Chrome/130.0",
            webSocketDebuggerUrl: "ws://127.0.0.1:1/devtools/browser/foreign",
          }),
        );
      },
      async (port) => {
        const status = await captureOutput(() =>
          main(["--connect", `http://127.0.0.1:${port}`, "--status"]),
        );
        assert.equal(status.code, 0);
        const parsed = JSON.parse(status.stdout);
        assert.equal(parsed.port, port);
        assert.equal(parsed.wsUrl, "ws://127.0.0.1:1/devtools/browser/foreign");

        const stop = await captureOutput(() => main(["--connect", String(port), "--stop"]));
        assert.equal(stop.code, 2);
        assert.match(stop.stderr, /refusing to stop/);
      },
    );
  } finally {
    if (prevSdk === undefined) delete process.env.EGO_WIN_SDK;
    else process.env.EGO_WIN_SDK = prevSdk;
    if (prevState === undefined) delete process.env.EGO_BROWSER_STATE_DIR;
    else process.env.EGO_BROWSER_STATE_DIR = prevState;
    await rm(dir, { recursive: true, force: true });
  }
});

test("bin/ego-browser.mjs ignores NaN watchdog env vars and exits 2 on invalid --connect", async () => {
  const port = await unusedPort();
  const ok = spawnSync(
    process.execPath,
    [join(root, "bin", "ego-browser.mjs"), "--connect", String(port), "--status"],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        EGO_WIN_WATCHDOG_MS: "not-a-number",
        EGO_WIN_EXIT_GRACE_MS: "not-a-number",
      },
    },
  );
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(JSON.parse(ok.stdout), { running: false });

  const bad = spawnSync(
    process.execPath,
    [join(root, "bin", "ego-browser.mjs"), "--connect", "99999", "--status"],
    { encoding: "utf8" },
  );
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /invalid --connect value/);
});

test("install-skill.mjs installs cleanly under a custom --name", async () => {
  const { existsSync } = await import("node:fs");
  const dir = await mkdtemp(join(tmpdir(), "ego-win-skill-"));
  const skillsDir = join(dir, "skills");
  const binDir = join(dir, "bin");
  try {
    const result = spawnSync(
      process.execPath,
      [
        join(root, "scripts", "install-skill.mjs"),
        "--name",
        "custom-browser",
        "--skills-dir",
        skillsDir,
        "--bin-dir",
        binDir,
      ],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(join(skillsDir, "custom-browser", "SKILL.md")), true);
    assert.equal(existsSync(join(binDir, "custom-browser.cmd")), true);
    assert.equal(existsSync(join(binDir, "custom-browser")), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("resolveOwnedRecord finds port-namespaced and legacy-root ownership records symmetrically", async () => {
  const { clearOwnedBrowser, readOwnedBrowser, recordOwnedBrowser } = await import(
    "../src/ownership.mjs"
  );
  const dir = await mkdtemp(join(tmpdir(), "ego-win-cli-own-"));
  const prevState = process.env.EGO_BROWSER_STATE_DIR;
  const prevPort = process.env.EGO_WIN_PORT;
  process.env.EGO_BROWSER_STATE_DIR = dir;
  delete process.env.EGO_WIN_PORT;
  try {
    const endpoint9333 = { port: 9333, wsUrl: "ws://127.0.0.1:9333/devtools/browser/one" };
    await recordOwnedBrowser({ ...endpoint9333, pid: 101 }, 9333);

    const foundByPort = await resolveOwnedRecord(endpoint9333);
    assert.equal(foundByPort.owned?.pid, 101);
    assert.equal(foundByPort.clearPort, 9333);
    await clearOwnedBrowser(foundByPort.clearPort);
    assert.equal(await readOwnedBrowser(9333), null);

    const legacyEndpoint = { port: 9333, wsUrl: "ws://127.0.0.1:9333/devtools/browser/legacy" };
    await recordOwnedBrowser({ ...legacyEndpoint, pid: 202 }, null);

    const foundLegacy = await resolveOwnedRecord(legacyEndpoint);
    assert.equal(foundLegacy.owned?.pid, 202);
    assert.equal(foundLegacy.clearPort, null);
    await clearOwnedBrowser(foundLegacy.clearPort);
    assert.equal(await readOwnedBrowser(null), null);

    const endpoint9335 = { port: 9335, wsUrl: "ws://127.0.0.1:9335/devtools/browser/p35" };
    const endpoint9336 = { port: 9336, wsUrl: "ws://127.0.0.1:9336/devtools/browser/p36" };
    await recordOwnedBrowser({ ...endpoint9335, pid: 305 }, 9335);
    await recordOwnedBrowser({ ...endpoint9336, pid: 306 }, 9336);
    assert.equal((await resolveOwnedRecord(endpoint9335)).owned?.pid, 305);
    assert.equal((await resolveOwnedRecord(endpoint9336)).owned?.pid, 306);
    assert.equal((await resolveOwnedRecord({ port: 9335, wsUrl: endpoint9336.wsUrl })).owned, null);
  } finally {
    if (prevState === undefined) delete process.env.EGO_BROWSER_STATE_DIR;
    else process.env.EGO_BROWSER_STATE_DIR = prevState;
    if (prevPort === undefined) delete process.env.EGO_WIN_PORT;
    else process.env.EGO_WIN_PORT = prevPort;
    await rm(dir, { recursive: true, force: true });
  }
});

function encodeWsFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, "utf8");
  if (data.length < 126) {
    return Buffer.concat([Buffer.from([0x80 | opcode, data.length]), data]);
  }
  const header = Buffer.alloc(4);
  header[0] = 0x80 | opcode;
  header[1] = 126;
  header.writeUInt16BE(data.length, 2);
  return Buffer.concat([header, data]);
}

async function withMockCdpServer({ ignoreClose }, body) {
  const { createHash } = await import("node:crypto");
  const sockets = new Set();
  const server = createServer((req, res) => {
    if (req.url === "/json/version") {
      const { port } = server.address();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          Browser: "Chrome/130.0",
          webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/mock`,
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.on("upgrade", (req, socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    const key = req.headers["sec-websocket-key"];
    const accept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );

    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        const opcode = buffer[0] & 0x0f;
        const masked = (buffer[1] & 0x80) !== 0;
        let len = buffer[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buffer.length < 4) return;
          len = buffer.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buffer.length < 10) return;
          len = Number(buffer.readBigUInt64BE(2));
          offset = 10;
        }
        const total = offset + (masked ? 4 : 0) + len;
        if (buffer.length < total) return;
        let payload = buffer.subarray(offset + (masked ? 4 : 0), total);
        if (masked) {
          const mask = buffer.subarray(offset, offset + 4);
          payload = Buffer.from(payload);
          for (let i = 0; i < payload.length; i += 1) {
            payload[i] ^= mask[i & 3];
          }
        }
        buffer = buffer.subarray(total);

        if (opcode === 0x8) {
          if (!ignoreClose) {
            socket.write(encodeWsFrame(0x8, Buffer.alloc(0)));
            socket.end();
          }
          continue;
        }
        if (opcode !== 0x1) continue;
        const msg = JSON.parse(payload.toString("utf8"));
        const result =
          msg.method === "SystemInfo.getProcessInfo"
            ? { processInfo: [{ type: "browser", id: 4242 }] }
            : msg.method === "Target.getTargets"
              ? { targetInfos: [] }
              : {};
        socket.write(encodeWsFrame(0x1, JSON.stringify({ id: msg.id, result })));
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    return await body(port);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
}

test("bin/ego-browser-e2e.mjs exits cleanly within grace timer when server ignores WS close", async () => {
  const { writeFile } = await import("node:fs/promises");
  const { spawn } = await import("node:child_process");
  const dir = await mkdtemp(join(tmpdir(), "ego-win-e2e-grace-"));
  const mockSdk = join(dir, "mock-sdk.mjs");
  await writeFile(
    mockSdk,
    `export function installEgoSdk() {}
export async function runMain() { return 0; }
export async function disposeEgoSdk() {}
`,
    "utf8",
  );

  const runChild = (port, graceMs) =>
    new Promise((resolve, reject) => {
      const start = Date.now();
      const child = spawn(
        process.execPath,
        [join(root, "bin", "ego-browser-e2e.mjs"), "--sdk-path", mockSdk],
        {
          env: {
            ...process.env,
            EGO_WIN_PORT: String(port),
            EGO_WIN_EXIT_GRACE_MS: String(graceMs),
            EGO_BROWSER_STATE_DIR: join(dir, "state"),
            EGO_WIN_CURSOR: "0",
          },
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.on("error", reject);
      child.on("close", (code) => {
        resolve({ code, elapsed: Date.now() - start, stderr });
      });
      child.stdin.end("");
    });

  try {
    await withMockCdpServer({ ignoreClose: true }, async (port) => {
      const res = await runChild(port, 300);
      assert.equal(res.code, 0, res.stderr);
      assert.ok(res.elapsed < 2500, `expected exit within grace timer, took ${res.elapsed}ms`);
    });

    await withMockCdpServer({ ignoreClose: false }, async (port) => {
      const res = await runChild(port, 5000);
      assert.equal(res.code, 0, res.stderr);
      assert.ok(res.elapsed < 2500, `expected fast normal exit without waiting grace, took ${res.elapsed}ms`);
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("--help, unknown flags, positional args, and empty stdin exit without spawning Chrome", async () => {
  const port = await unusedPort();
  const dir = await mkdtemp(join(tmpdir(), "ego-win-cli-help-"));
  const env = {
    ...process.env,
    EGO_WIN_PORT: String(port),
    EGO_WIN_DATA_DIR: dir,
    EGO_WIN_PROFILE_DIR: join(dir, "profile"),
    EGO_BROWSER_STATE_DIR: join(dir, "state"),
    EGO_WIN_CHROME: join(dir, "must-not-be-spawned.exe"),
  };
  try {
    for (const flag of ["--help", "-h"]) {
      const res = spawnSync(process.execPath, [join(root, "bin", "ego-browser.mjs"), flag], {
        input: "",
        encoding: "utf8",
        env,
      });
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /Usage:/);
    }

    const unknown = spawnSync(
      process.execPath,
      [join(root, "bin", "ego-browser.mjs"), "--not-a-flag"],
      { input: "console.log(1)", encoding: "utf8", env },
    );
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /unknown option: --not-a-flag/);
    assert.match(unknown.stderr, /Usage:/);

    const positional = spawnSync(
      process.execPath,
      [join(root, "bin", "ego-browser.mjs"), "script.mjs"],
      { input: "", encoding: "utf8", env },
    );
    assert.equal(positional.status, 2);
    assert.match(positional.stderr, /unexpected argument: script\.mjs/);
    assert.match(positional.stderr, /Usage:/);

    const emptyStdin = spawnSync(process.execPath, [join(root, "bin", "ego-browser.mjs")], {
      input: "   \n",
      encoding: "utf8",
      env,
    });
    assert.equal(emptyStdin.status, 2);
    assert.match(emptyStdin.stderr, /Usage:/);

    const status = spawnSync(process.execPath, [join(root, "bin", "ego-browser.mjs"), "--status"], {
      encoding: "utf8",
      env,
    });
    assert.equal(status.status, 0, status.stderr);
    assert.deepEqual(JSON.parse(status.stdout), { running: false });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

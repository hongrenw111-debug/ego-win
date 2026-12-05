import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  clearOwnedBrowser,
  isOwned,
  readOwnedBrowser,
  recordOwnedBrowser,
} from "../src/ownership.mjs";

async function withState(body) {
  const dir = await mkdtemp(join(tmpdir(), "ego-win-own-"));
  const previous = process.env.EGO_BROWSER_STATE_DIR;
  process.env.EGO_BROWSER_STATE_DIR = dir;
  try {
    return await body();
  } finally {
    if (previous === undefined) delete process.env.EGO_BROWSER_STATE_DIR;
    else process.env.EGO_BROWSER_STATE_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
}

test("a launched browser is recorded as owned", async () => {
  await withState(async () => {
    await recordOwnedBrowser({ port: 9333, wsUrl: "ws://127.0.0.1:9333/a", pid: 42 });
    const record = await readOwnedBrowser();
    assert.equal(record.port, 9333);
    assert.equal(record.pid, 42);
    assert.equal(record.owned, true);
  });
});

test("stopping clears the record", async () => {
  await withState(async () => {
    await recordOwnedBrowser({ port: 9333, wsUrl: "ws://127.0.0.1:9333/a", pid: 1 });
    await clearOwnedBrowser();
    assert.equal(await readOwnedBrowser(), null);
  });
});

test("no record means the browser is not ours", async () => {
  await withState(async () => {
    const endpoint = { port: 9333, wsUrl: "ws://127.0.0.1:9333/a" };
    assert.equal(isOwned(await readOwnedBrowser(), endpoint), false);
  });
});

test("the same port with a new browser process is not ours", async () => {
  await withState(async () => {
    await recordOwnedBrowser({ port: 9333, wsUrl: "ws://127.0.0.1:9333/old", pid: 1 });
    const record = await readOwnedBrowser();
    // The websocket URL carries the browser's own id, so a restarted browser on
    // the same port is a different browser even though the port matches.
    assert.equal(isOwned(record, { port: 9333, wsUrl: "ws://127.0.0.1:9333/new" }), false);
    assert.equal(isOwned(record, { port: 9333, wsUrl: "ws://127.0.0.1:9333/old" }), true);
  });
});

test("a corrupt record is not treated as ownership", async () => {
  await withState(async () => {
    const { writeFile, mkdir } = await import("node:fs/promises");
    const { endpointFile } = await import("../src/paths.mjs");
    await mkdir(join(process.env.EGO_BROWSER_STATE_DIR), { recursive: true });
    await writeFile(endpointFile(), "{ not json", "utf8");
    assert.equal(await readOwnedBrowser(), null);
  });
});

test("different EGO_WIN_PORT values keep independent ownership records", async () => {
  await withState(async () => {
    const prevPort = process.env.EGO_WIN_PORT;
    try {
      process.env.EGO_WIN_PORT = "9335";
      await recordOwnedBrowser({ port: 9335, wsUrl: "ws://127.0.0.1:9335/a", pid: 101 });

      process.env.EGO_WIN_PORT = "9336";
      await recordOwnedBrowser({ port: 9336, wsUrl: "ws://127.0.0.1:9336/b", pid: 202 });

      process.env.EGO_WIN_PORT = "9335";
      assert.equal((await readOwnedBrowser()).pid, 101);
      await clearOwnedBrowser();
      assert.equal(await readOwnedBrowser(), null);

      process.env.EGO_WIN_PORT = "9336";
      assert.equal((await readOwnedBrowser()).pid, 202);
    } finally {
      if (prevPort === undefined) delete process.env.EGO_WIN_PORT;
      else process.env.EGO_WIN_PORT = prevPort;
    }
  });
});

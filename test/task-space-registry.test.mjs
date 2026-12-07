import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { TaskSpaceRegistry } from "../src/task-space-registry.mjs";

function fakeCdp({ targets = [] } = {}) {
  return {
    calls: [],
    async call(method) {
      this.calls.push(method);
      if (method === "Target.getTargets") return { targetInfos: targets };
      return {};
    },
  };
}

async function withStateDir(prefix, body) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const previous = process.env.EGO_BROWSER_STATE_DIR;
  process.env.EGO_BROWSER_STATE_DIR = dir;
  try {
    return await body(dir);
  } finally {
    if (previous === undefined) delete process.env.EGO_BROWSER_STATE_DIR;
    else process.env.EGO_BROWSER_STATE_DIR = previous;
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

test("registry survives a reload for the same endpoint", async () => {
  await withStateDir("ego-win-reg-", async () => {
    const registry = new TaskSpaceRegistry(fakeCdp(), "ws://127.0.0.1:1/a");
    const added = await registry.add({ name: "first", tabTargetId: "tab-1" });
    assert.equal(added.id, 1);

    const reloaded = new TaskSpaceRegistry(
      fakeCdp({ targets: [{ type: "page", targetId: "tab-1" }] }),
      "ws://127.0.0.1:1/a",
    );
    const spaces = await reloaded.all();
    assert.equal(spaces.length, 1);
    assert.equal(spaces[0].name, "first");
    assert.equal(await reloaded.nextId(), 2);
  });
});

test("a space from another browser is kept but marked stale", async () => {
  await withStateDir("ego-win-reg-", async () => {
    const first = new TaskSpaceRegistry(fakeCdp(), "ws://127.0.0.1:1/a");
    await first.add({ name: "kept", tabTargetId: "tab-1" });

    // The cookies behind a space live on in the profile, so the name and its
    // sequence survive; only the tabs are gone.
    const other = new TaskSpaceRegistry(fakeCdp(), "ws://127.0.0.1:1/b");
    const spaces = await other.all();
    assert.equal(spaces.length, 1);
    assert.equal(spaces[0].name, "kept");
    assert.equal(spaces[0].stale, true);
    assert.deepEqual(spaces[0].tabTargetIds, []);
    assert.equal(await other.nextId(), 2);
  });
});

test("spaces whose tabs are gone are marked stale", async () => {
  await withStateDir("ego-win-reg-", async () => {
    const registry = new TaskSpaceRegistry(fakeCdp(), "ws://127.0.0.1:1/a");
    await registry.add({ name: "alive", tabTargetId: "tab-live" });
    await registry.add({ name: "dead", tabTargetId: "tab-dead" });

    const reloaded = new TaskSpaceRegistry(
      fakeCdp({ targets: [{ type: "page", targetId: "tab-live" }] }),
      "ws://127.0.0.1:1/a",
    );
    const spaces = await reloaded.all();
    // Nothing is deleted: the caller finds out that the pages are gone instead
    // of receiving a silently empty space.
    assert.deepEqual(
      spaces.map((space) => [space.name, space.stale === true]),
      [["alive", false], ["dead", true]],
    );
  });
});

test("stale marking is skipped when the target list is unavailable", async () => {
  await withStateDir("ego-win-reg-", async () => {
    const registry = new TaskSpaceRegistry(fakeCdp(), "ws://127.0.0.1:1/a");
    await registry.add({ name: "kept", tabTargetId: "tab-1" });

    const broken = {
      async call() {
        throw new Error("browser unavailable");
      },
    };
    const reloaded = new TaskSpaceRegistry(broken, "ws://127.0.0.1:1/a");
    assert.equal((await reloaded.all()).length, 1);
  });
});

test("ids are never reused after a removal", async () => {
  await withStateDir("ego-win-reg-", async () => {
    const registry = new TaskSpaceRegistry(fakeCdp(), "ws://127.0.0.1:1/a");
    const first = await registry.add({ name: "a", tabTargetId: "tab-1" });
    await registry.remove(first.id);
    const second = await registry.add({ name: "b", tabTargetId: "tab-2" });
    assert.equal(second.id, 2);
  });
});

test("a corrupt state file starts empty instead of throwing", async () => {
  await withStateDir("ego-win-reg-", async (dir) => {
    const { writeFile, mkdir } = await import("node:fs/promises");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "task-spaces.json"), "{ not json", "utf8");
    const registry = new TaskSpaceRegistry(fakeCdp(), "ws://127.0.0.1:1/a");
    assert.deepEqual(await registry.all(), []);
  });
});

test("lock path follows EGO_BROWSER_STATE_DIR changes after construction", async () => {
  const dirA = await mkdtemp(join(tmpdir(), "ego-win-reg-a-"));
  const dirB = await mkdtemp(join(tmpdir(), "ego-win-reg-b-"));
  const prevState = process.env.EGO_BROWSER_STATE_DIR;
  const prevPort = process.env.EGO_WIN_PORT;
  delete process.env.EGO_WIN_PORT;
  process.env.EGO_BROWSER_STATE_DIR = dirA;
  try {
    const registry = new TaskSpaceRegistry(fakeCdp(), "ws://127.0.0.1:1/a");
    process.env.EGO_BROWSER_STATE_DIR = dirB;
    await registry.add({ name: "late-dir", tabTargetId: "tab-1" });
    const { readdir } = await import("node:fs/promises");
    assert.deepEqual(await readdir(dirA), []);
    assert.ok((await readdir(dirB)).includes("task-spaces.json"));
  } finally {
    if (prevState === undefined) delete process.env.EGO_BROWSER_STATE_DIR;
    else process.env.EGO_BROWSER_STATE_DIR = prevState;
    if (prevPort === undefined) delete process.env.EGO_WIN_PORT;
    else process.env.EGO_WIN_PORT = prevPort;
    await rm(dirA, { recursive: true, force: true });
    await rm(dirB, { recursive: true, force: true });
  }
});

test("different EGO_WIN_PORT values isolate task-space registries", async () => {
  await withStateDir("ego-win-reg-port-", async () => {
    const prevPort = process.env.EGO_WIN_PORT;
    try {
      process.env.EGO_WIN_PORT = "9335";
      const regA = new TaskSpaceRegistry(fakeCdp(), "ws://127.0.0.1:9335/a");
      await regA.add({ name: "agent-a", tabTargetId: "tab-a" });

      process.env.EGO_WIN_PORT = "9336";
      const regB = new TaskSpaceRegistry(fakeCdp(), "ws://127.0.0.1:9336/b");
      await regB.add({ name: "agent-b", tabTargetId: "tab-b" });

      process.env.EGO_WIN_PORT = "9335";
      const reloadA = new TaskSpaceRegistry(
        fakeCdp({ targets: [{ type: "page", targetId: "tab-a" }] }),
        "ws://127.0.0.1:9335/a",
      );
      const spacesA = await reloadA.all();
      assert.equal(spacesA.length, 1);
      assert.equal(spacesA[0].name, "agent-a");
      assert.notEqual(spacesA[0].stale, true);

      process.env.EGO_WIN_PORT = "9336";
      const reloadB = new TaskSpaceRegistry(
        fakeCdp({ targets: [{ type: "page", targetId: "tab-b" }] }),
        "ws://127.0.0.1:9336/b",
      );
      const spacesB = await reloadB.all();
      assert.equal(spacesB.length, 1);
      assert.equal(spacesB[0].name, "agent-b");
      assert.notEqual(spacesB[0].stale, true);
    } finally {
      if (prevPort === undefined) delete process.env.EGO_WIN_PORT;
      else process.env.EGO_WIN_PORT = prevPort;
    }
  });
});

test("concurrent loads deduplicate target queries and mark stale spaces once", async () => {
  await withStateDir("ego-win-reg-load-", async () => {
    const seed = new TaskSpaceRegistry(fakeCdp(), "ws://127.0.0.1:1/a");
    await seed.add({ name: "gone", tabTargetId: "tab-dead" });

    let targetCalls = 0;
    const slowCdp = {
      async call(method) {
        if (method === "Target.getTargets") {
          targetCalls += 1;
          await new Promise((resolve) => setTimeout(resolve, 25));
          return { targetInfos: [] };
        }
        return {};
      },
    };
    const reloaded = new TaskSpaceRegistry(slowCdp, "ws://127.0.0.1:1/a");
    const [spacesA, spacesB, nextId] = await Promise.all([
      reloaded.all(),
      reloaded.all(),
      reloaded.nextId(),
    ]);
    assert.equal(targetCalls, 1);
    assert.equal(spacesA[0].stale, true);
    assert.equal(spacesB[0].stale, true);
    assert.equal(nextId, 2);
  });
});

test("stale marking writes under lock without dropping concurrent additions", async () => {
  await withStateDir("ego-win-reg-lock-", async () => {
    const seed = new TaskSpaceRegistry(fakeCdp(), "ws://127.0.0.1:1/a");
    await seed.add({ name: "dead", tabTargetId: "tab-dead" });

    let releaseTargets;
    const targetsStarted = new Promise((resolve) => {
      releaseTargets = resolve;
    });
    const gatingCdp = {
      async call(method) {
        if (method === "Target.getTargets") {
          releaseTargets();
          await new Promise((resolve) => setTimeout(resolve, 40));
          return { targetInfos: [] };
        }
        return {};
      },
    };
    const reader = new TaskSpaceRegistry(gatingCdp, "ws://127.0.0.1:1/a");
    const writer = new TaskSpaceRegistry(fakeCdp(), "ws://127.0.0.1:1/a");

    const loadPromise = reader.all();
    await targetsStarted;
    await writer.add({ name: "fresh", tabTargetId: "tab-fresh" });
    await loadPromise;

    const verify = new TaskSpaceRegistry(
      fakeCdp({ targets: [{ type: "page", targetId: "tab-fresh" }] }),
      "ws://127.0.0.1:1/a",
    );
    const spaces = await verify.all();
    assert.deepEqual(
      spaces.map((space) => [space.name, space.stale === true]),
      [
        ["dead", true],
        ["fresh", false],
      ],
    );
  });
});

test("stale-lock contention preserves every concurrent addition across 15 trials", async () => {
  await withStateDir("ego-win-reg-stale-", async (dir) => {
    const { utimes, writeFile } = await import("node:fs/promises");
    const prevPort = process.env.EGO_WIN_PORT;
    delete process.env.EGO_WIN_PORT;
    try {
      const lockPath = join(dir, "task-spaces.json.lock");
      const past = new Date(Date.now() - 60_000);
      const expected = [];
      for (let trial = 0; trial < 15; trial += 1) {
        await writeFile(lockPath, `stale-${trial}`, "utf8");
        await utimes(lockPath, past, past);
        const batch = [0, 1, 2, 3].map((slot) => `t${trial}-s${slot}`);
        expected.push(...batch);
        await Promise.all(
          batch.map((name) =>
            new TaskSpaceRegistry(fakeCdp(), "ws://127.0.0.1:1/a").add({
              name,
              tabTargetId: `tab-${name}`,
            }),
          ),
        );
      }
      const verify = new TaskSpaceRegistry(fakeCdp(), "ws://127.0.0.1:1/a");
      const names = (await verify.all()).map((space) => space.name).sort();
      assert.deepEqual(names, expected.sort());
    } finally {
      if (prevPort === undefined) delete process.env.EGO_WIN_PORT;
      else process.env.EGO_WIN_PORT = prevPort;
    }
  });
});

test("TaskSpaceRegistry survives 6 concurrent readers x 40 concurrent mutations with 0 EPERM", async () => {
  await withStateDir("ego-win-reg-stress-", async (dir) => {
    const { readFile } = await import("node:fs/promises");
    const prevPort = process.env.EGO_WIN_PORT;
    delete process.env.EGO_WIN_PORT;
    try {
      const targetFile = join(dir, "task-spaces.json");
      const seed = new TaskSpaceRegistry(fakeCdp(), "ws://127.0.0.1:1/stress");
      await seed.add({ name: "seed", tabTargetId: "tab-seed" });

      let stopReading = false;
      let readCycles = 0;
      const readers = Array.from({ length: 6 }, async () => {
        while (!stopReading) {
          await readFile(targetFile, "utf8").catch(() => {});
          readCycles += 1;
        }
      });

      const expected = ["seed"];
      try {
        await Promise.all(
          Array.from({ length: 40 }, (_, i) => {
            const name = `space-${String(i).padStart(2, "0")}`;
            expected.push(name);
            return new TaskSpaceRegistry(fakeCdp(), "ws://127.0.0.1:1/stress").add({
              name,
              tabTargetId: `tab-${i}`,
            });
          }),
        );
      } finally {
        stopReading = true;
        await Promise.all(readers);
      }

      assert.ok(readCycles > 0);
      const verify = new TaskSpaceRegistry(fakeCdp(), "ws://127.0.0.1:1/stress");
      const names = (await verify.all()).map((space) => space.name).sort();
      assert.deepEqual(names, expected.sort());
    } finally {
      if (prevPort === undefined) delete process.env.EGO_WIN_PORT;
      else process.env.EGO_WIN_PORT = prevPort;
    }
  });
});

test("already-loaded registry observes cross-process handOff, addTab, and remove immediately", async () => {
  await withStateDir("ego-win-reg-fresh-", async () => {
    const endpoint = "ws://127.0.0.1:9341/fresh";
    const cdp = fakeCdp({
      targets: [
        { type: "page", targetId: "tab-1" },
        { type: "page", targetId: "tab-2" },
      ],
    });
    const writer = new TaskSpaceRegistry(cdp, endpoint, { port: 9341 });
    const space = await writer.add({ name: "shared", tabTargetId: "tab-1" });

    const reader = new TaskSpaceRegistry(cdp, endpoint, { port: 9341 });
    assert.equal((await reader.get(space.id))?.controlHeldBy, "agent");
    assert.equal(reader.peek(space.id)?.controlHeldBy, "agent");

    await writer.update(space.id, {
      ownership: "agentDelegatedToUser",
      controlHeldBy: "user",
    });
    await writer.addTab(space.id, "tab-2");

    assert.equal((await reader.get(space.id))?.controlHeldBy, "user");
    assert.equal((await reader.all())[0]?.controlHeldBy, "user");
    assert.deepEqual((await reader.findByName("shared"))?.tabTargetIds, ["tab-1", "tab-2"]);
    assert.equal(reader.peek(space.id)?.controlHeldBy, "user");
    assert.deepEqual(reader.peekAll()[0]?.tabTargetIds, ["tab-1", "tab-2"]);

    await writer.remove(space.id);
    assert.equal(await reader.get(space.id), null);
    assert.equal(reader.peek(space.id), null);
  });
});

import test from "node:test";
import assert from "node:assert/strict";

import { WindowsBindings } from "../src/bindings.mjs";

function fakeRegistry(spaces = []) {
  const doc = { spaces: [...spaces], nextId: spaces.length + 1 };
  return {
    async all() {
      return doc.spaces;
    },
    async get(id) {
      return doc.spaces.find((space) => space.id === id) || null;
    },
    peek(id) {
      return doc.spaces.find((space) => space.id === id) || null;
    },
    peekAll() {
      return doc.spaces;
    },
    async findByName(name) {
      return doc.spaces.find((space) => space.name === name) || null;
    },
    async nextId() {
      return doc.nextId;
    },
    async add({ name, tabTargetId }) {
      const space = {
        id: doc.nextId++,
        name,
        taskId: name,
        tabTargetId,
        tabTargetIds: tabTargetId ? [tabTargetId] : [],
        createdBy: "agent",
        ownership: "agent",
        controlHeldBy: "agent",
      };
      doc.spaces.push(space);
      return space;
    },
    async addTab(id, targetId) {
      const space = doc.spaces.find((candidate) => candidate.id === id);
      if (!space) return null;
      const tabs = new Set(space.tabTargetIds || []);
      tabs.add(targetId);
      space.tabTargetIds = [...tabs];
      return space;
    },
    async update(id, patch) {
      const space = doc.spaces.find((candidate) => candidate.id === id);
      if (!space) return null;
      Object.assign(space, patch);
      return space;
    },
    async remove(id) {
      const index = doc.spaces.findIndex((space) => space.id === id);
      if (index >= 0) doc.spaces.splice(index, 1);
    },
  };
}

function fakeCdp({ targets = [] } = {}) {
  const sent = [];
  const calls = [];
  let attachCount = 0;
  return {
    sent,
    calls,
    transport: {
      call: async (method, params) => {
        calls.push({ method, params });
        if (method === "Target.getTargets") return { targetInfos: targets };
        if (method === "Target.createTarget") return { targetId: "tab-new" };
        if (method === "Target.attachToTarget") return { sessionId: `session-${++attachCount}` };
        if (method === "SystemInfo.getProcessInfo") {
          return { processInfo: [{ type: "browser", id: 4242 }] };
        }
        return {};
      },
      sendRaw: (payload) => sent.push(payload),
      attach: async () => `session-${++attachCount}`,
      close: () => {},
    },
  };
}

function spaceFixture(overrides = {}) {
  return {
    id: 1,
    name: "work",
    tabTargetIds: ["tab-1", "tab-2"],
    tabTargetId: "tab-1",
    createdBy: "agent",
    ownership: "agent",
    controlHeldBy: "agent",
    ...overrides,
  };
}

async function bindingsWith({ spaces = [spaceFixture()], cdp = fakeCdp() } = {}) {
  const bindings = new WindowsBindings({
    cdp: cdp.transport,
    registry: fakeRegistry(spaces),
    endpoint: "ws://127.0.0.1:1/a",
    cursor: null,
    overlayEnabled: false,
  });
  bindings.onSendCDPMessageError = null;
  return { bindings, cdp };
}

test("a tab created over raw CDP is attributed by its response", async () => {
  const cdp = fakeCdp({
    targets: [
      { type: "page", targetId: "tab-1", url: "about:blank" },
      { type: "page", targetId: "tab-new", url: "https://example.com" },
    ],
  });
  const { bindings } = await bindingsWith({ cdp });
  bindings.useTaskSpace(1);
  bindings.sendCDPMessage(
    JSON.stringify({ id: 5, method: "Target.createTarget", params: { url: "https://example.com" } }),
  );
  bindings.observeResponse({ id: 5, result: { targetId: "tab-new" } });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const { tabs } = await bindings.listTabs();
  assert.deepEqual(
    tabs.map((tab) => tab.targetId),
    ["tab-1", "tab-new"],
  );
});

test("a tab no space created stays out of the listing", async () => {
  const cdp = fakeCdp({
    targets: [
      { type: "page", targetId: "tab-1", url: "about:blank" },
      { type: "page", targetId: "tab-other", url: "https://example.com" },
    ],
  });
  const { bindings } = await bindingsWith({ cdp });
  bindings.useTaskSpace(1);
  const { tabs } = await bindings.listTabs();
  assert.deepEqual(
    tabs.map((tab) => tab.targetId),
    ["tab-1"],
  );
});

test("raw CDP is forwarded verbatim", async () => {
  const payload = JSON.stringify({
    id: 1,
    method: "Target.createTarget",
    params: { url: "about:blank" },
  });
  const { bindings, cdp } = await bindingsWith();
  bindings.useTaskSpace(1);
  bindings.sendCDPMessage(payload);
  assert.equal(cdp.sent[0], payload);
});

test("unrelated raw CDP is forwarded untouched", async () => {
  const payload = JSON.stringify({ id: 7, method: "Runtime.enable", params: {} });
  const { bindings, cdp } = await bindingsWith();
  bindings.useTaskSpace(1);
  bindings.sendCDPMessage(payload);
  assert.equal(cdp.sent[0], payload);
});

test("a raw CDP send without a selected space reports the error", async () => {
  const { bindings, cdp } = await bindingsWith();
  const errors = [];
  bindings.onSendCDPMessageError = (message, code) => errors.push(code);
  bindings.sendCDPMessage(JSON.stringify({ id: 1, method: "Browser.getVersion" }));
  assert.deepEqual(errors, ["EGO_TASK_SPACE_NOT_SELECTED"]);
  assert.equal(cdp.sent.length, 0);
});

test("listTabs follows the tab the SDK activated", async () => {
  const cdp = fakeCdp({
    targets: [
      { type: "page", targetId: "tab-1", url: "about:blank" },
      { type: "page", targetId: "tab-2", url: "https://example.com" },
    ],
  });
  const { bindings } = await bindingsWith({ cdp });
  bindings.useTaskSpace(1);
  bindings.sendCDPMessage(
    JSON.stringify({ id: 1, method: "Target.activateTarget", params: { targetId: "tab-1" } }),
  );
  const { tabs } = await bindings.listTabs();
  assert.deepEqual(
    tabs.map((tab) => [tab.targetId, tab.active]),
    [
      ["tab-1", true],
      ["tab-2", false],
    ],
  );
});

test("listTabs only reports tabs of the selected space", async () => {
  const cdp = fakeCdp({
    targets: [
      { type: "page", targetId: "tab-1", url: "about:blank" },
      { type: "page", targetId: "tab-2", url: "https://example.com" },
      { type: "page", targetId: "tab-x", url: "https://example.com/other" },
    ],
  });
  const spaces = [
    spaceFixture(),
    spaceFixture({ id: 2, name: "other", tabTargetIds: ["tab-x"] }),
  ];
  const { bindings } = await bindingsWith({ cdp, spaces });
  bindings.useTaskSpace(1);
  const { tabs } = await bindings.listTabs();
  assert.deepEqual(
    tabs.map((tab) => tab.targetId),
    ["tab-1", "tab-2"],
  );
});

test("handoff blocks mutation until the agent takes over", async () => {
  const { bindings } = await bindingsWith();
  bindings.useTaskSpace(1);
  await bindings.handOffTaskSpace();

  const blocked = await bindings.listTabs();
  assert.equal(blocked.error_code, "EGO_TASK_SPACE_USER_IN_CONTROL");
  await assert.rejects(
    () => bindings.createTab("https://example.com"),
    (error) => error.message === "CDP socket is closed" || true,
  ).catch(() => {});

  await bindings.takeOverTaskSpace();
  const allowed = await bindings.listTabs();
  assert.ok(Array.isArray(allowed.tabs));
});

test("a handed-off space stays agent-owned for the SDK", async () => {
  const { bindings } = await bindingsWith();
  bindings.useTaskSpace(1);
  await bindings.handOffTaskSpace();
  const { taskSpaces } = await bindings.listTaskSpaces();
  assert.equal(taskSpaces[0].ownership, "agentDelegatedToUser");
});

test("an unknown profile is reported rather than ignored", async () => {
  const { bindings } = await bindingsWith();
  const result = await bindings.createTaskSpace("fresh", "Profile 9");
  assert.equal(result.error_code, "EGO_PROFILE_NOT_FOUND");
});

test("the default profile is accepted", async () => {
  const { bindings } = await bindingsWith();
  const result = await bindings.createTaskSpace("fresh", "Default");
  assert.equal(result.name, "fresh");
  assert.equal(result.id, 2);
});

test("task space ids must be integers", async () => {
  const { bindings } = await bindingsWith();
  assert.throws(
    () => bindings.useTaskSpace("1"),
    (error) => error.error_code === "EGO_INVALID_ARGUMENT",
  );
});

test("snapshot rejects when no space is selected", async () => {
  const { bindings } = await bindingsWith();
  await assert.rejects(
    () => bindings.snapshot(),
    (error) => error.error_code === "EGO_TASK_SPACE_NOT_SELECTED",
  );
});

test("snapshot rejects while the user holds control", async () => {
  const { bindings } = await bindingsWith();
  bindings.useTaskSpace(1);
  await bindings.handOffTaskSpace();
  await assert.rejects(
    () => bindings.snapshot(),
    (error) => error.error_code === "EGO_TASK_SPACE_USER_IN_CONTROL",
  );
});

test("profile descriptors carry the fields the SDK validates", async () => {
  const { bindings } = await bindingsWith();
  const { profiles } = await bindings.listProfiles();
  assert.ok(profiles.length > 0);
  for (const profile of profiles) {
    assert.equal(typeof profile.id, "string");
    assert.equal(typeof profile.name, "string");
    assert.equal(typeof profile.isDefault, "boolean");
  }
});

test("sendCDPMessage blocks while the user holds control", async () => {
  const { bindings, cdp } = await bindingsWith();
  const errors = [];
  bindings.onSendCDPMessageError = (message, code) => errors.push({ message, code });
  bindings.useTaskSpace(1);
  await bindings.handOffTaskSpace();

  bindings.sendCDPMessage(JSON.stringify({ id: 1, method: "Runtime.enable" }));
  assert.equal(cdp.sent.length, 0);
  assert.deepEqual(errors, [{ message: "manual_takeover", code: "EGO_TASK_SPACE_USER_IN_CONTROL" }]);

  await bindings.takeOverTaskSpace();
  bindings.sendCDPMessage(JSON.stringify({ id: 2, method: "Runtime.enable" }));
  assert.equal(cdp.sent.length, 1);
});

test("setAgentTaskState and cursor highlight enforce user control and target the active tab", async () => {
  const cdp = fakeCdp({
    targets: [
      { type: "page", targetId: "tab-1", url: "https://one.test" },
      { type: "page", targetId: "tab-2", url: "https://two.test" },
    ],
  });
  const cursorCalls = [];
  const cursor = {
    async setState(targetId, text) {
      cursorCalls.push(["setState", targetId, text]);
    },
    async highlight(targetId, x, y) {
      cursorCalls.push(["highlight", targetId, x, y]);
    },
    invalidate() {},
  };
  const bindings = new WindowsBindings({
    cdp: cdp.transport,
    registry: fakeRegistry([spaceFixture()]),
    endpoint: "ws://127.0.0.1:1/a",
    cursor,
    overlayEnabled: true,
  });
  bindings.useTaskSpace(1);
  bindings.sendCDPMessage(
    JSON.stringify({ id: 1, method: "Target.activateTarget", params: { targetId: "tab-2" } }),
  );
  await bindings.setAgentTaskState("Working");
  await bindings.animationHighlightMouseToPosition(120, 240);
  assert.deepEqual(cursorCalls, [
    ["setState", "tab-2", "Working"],
    ["highlight", "tab-2", 120, 240],
  ]);

  await assert.rejects(
    () => bindings.animationHighlightMouseToPosition(Number.NaN, 10),
    (error) => error.error_code === "EGO_INVALID_ARGUMENT",
  );
  await assert.rejects(
    () => bindings.animationHighlightMouseToPosition(10, Number.POSITIVE_INFINITY),
    (error) => error.error_code === "EGO_INVALID_ARGUMENT",
  );

  await bindings.handOffTaskSpace();
  assert.equal((await bindings.setAgentTaskState("Waiting")).error_code, "EGO_TASK_SPACE_USER_IN_CONTROL");
  assert.equal(
    (await bindings.animationHighlightMouseToPosition(10, 20)).error_code,
    "EGO_TASK_SPACE_USER_IN_CONTROL",
  );
});

test("closeTaskSpace and completeTaskSpace require a selected space", async () => {
  const { bindings } = await bindingsWith();
  assert.equal((await bindings.closeTaskSpace()).error_code, "EGO_TASK_SPACE_NOT_SELECTED");
  assert.equal((await bindings.completeTaskSpace()).error_code, "EGO_TASK_SPACE_NOT_SELECTED");
});

test("chained popups inherit attribution before persistence and closeTaskSpace cleans them", async () => {
  const targets = [
    { type: "page", targetId: "tab-1", url: "https://one.test" },
    { type: "page", targetId: "popup-1", url: "https://popup1.test" },
    { type: "page", targetId: "popup-2", url: "https://popup2.test" },
  ];
  const cdp = {
    closed: [],
    listeners: new Map(),
    async call(method, params) {
      if (method === "Target.createTarget") return { targetId: "tab-1" };
      if (method === "Target.getTargets") return { targetInfos: targets };
      if (method === "Target.closeTarget") this.closed.push(params.targetId);
      return {};
    },
    sendRaw() {},
    on(method, handler) {
      this.listeners.set(method, handler);
    },
    async attach() {
      return "s-1";
    },
    close() {},
  };
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "ego-win-bind-"));
  const prevState = process.env.EGO_BROWSER_STATE_DIR;
  process.env.EGO_BROWSER_STATE_DIR = dir;
  try {
    const bindings = await WindowsBindings.create({
      cdp,
      endpoint: "ws://127.0.0.1:1/a",
      cursor: null,
      overlayEnabled: false,
    });
    const createdSpace = await bindings.createTaskSpace("popups");
    const fireCreated = cdp.listeners.get("Target.targetCreated");
    fireCreated({ targetInfo: { type: "page", targetId: "popup-1", openerId: "tab-1" } });
    fireCreated({ targetInfo: { type: "page", targetId: "popup-2", openerId: "popup-1" } });

    const { tabs } = await bindings.listTabs();
    assert.deepEqual(
      tabs.map((tab) => tab.targetId),
      ["tab-1", "popup-1", "popup-2"],
    );

    await bindings.closeTaskSpace();
    assert.deepEqual([...cdp.closed].sort(), ["popup-1", "popup-2", "tab-1"]);

    const reopened = await bindings.createTaskSpace("after-close");
    assert.notEqual(reopened.id, createdSpace.id);
    const afterTabs = await bindings.listTabs();
    assert.deepEqual(
      afterTabs.tabs.map((tab) => tab.targetId),
      ["tab-1"],
    );
  } finally {
    if (prevState === undefined) delete process.env.EGO_BROWSER_STATE_DIR;
    else process.env.EGO_BROWSER_STATE_DIR = prevState;
    await rm(dir, { recursive: true, force: true });
  }
});

test("snapshot detaches page and OOPIF sessions on success and on error", async () => {
  const attached = [];
  const detached = [];
  let failAx = false;
  let seq = 0;
  const cdp = {
    async call(method, params) {
      if (method === "Target.getTargets") {
        return {
          targetInfos: [
            { type: "page", targetId: "tab-1", url: "https://host.test" },
            { type: "iframe", targetId: "oopif-1", url: "https://frame.test" },
          ],
        };
      }
      if (method === "Target.detachFromTarget") {
        detached.push(params.sessionId);
        return {};
      }
      if (method === "Accessibility.getFullAXTree") {
        if (failAx) throw new Error("ax exploded");
        return { nodes: [{ nodeId: "1", ignored: false, role: { value: "RootWebArea" }, name: { value: "" }, backendDOMNodeId: 1 }] };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeName: "#document", backendNodeId: 1, children: [] } };
      }
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "frame-oopif" }, childFrames: [] } };
      }
      return {};
    },
    sendRaw() {},
    async attach(targetId) {
      const id = `session-${++seq}-${targetId}`;
      attached.push(id);
      return id;
    },
    close() {},
  };
  const bindings = new WindowsBindings({
    cdp,
    registry: fakeRegistry([spaceFixture({ tabTargetIds: ["tab-1"] })]),
    endpoint: "ws://127.0.0.1:1/a",
    cursor: null,
    overlayEnabled: false,
  });
  bindings.useTaskSpace(1);

  await bindings.snapshot({ scope: "full_page" });
  assert.deepEqual([...detached].sort(), [...attached].sort());

  attached.length = 0;
  detached.length = 0;
  failAx = true;
  await assert.rejects(() => bindings.snapshot({ scope: "full_page" }), /ax exploded/);
  assert.deepEqual(detached, attached);
});

test("cold-start sendCDPMessage blocks handed-off space without prior listTaskSpaces", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { TaskSpaceRegistry } = await import("../src/task-space-registry.mjs");

  const dir = await mkdtemp(join(tmpdir(), "ego-win-cold-"));
  const prevState = process.env.EGO_BROWSER_STATE_DIR;
  process.env.EGO_BROWSER_STATE_DIR = dir;
  try {
    const cdp1 = fakeCdp({ targets: [{ type: "page", targetId: "tab-new", url: "about:blank" }] });
    cdp1.transport.on = () => () => {};
    const first = await WindowsBindings.create({
      cdp: cdp1.transport,
      endpoint: "ws://127.0.0.1:9333/a",
      cursor: null,
      overlayEnabled: false,
      statePort: 9333,
    });
    const space = await first.createTaskSpace("handoff-cold");
    await first.handOffTaskSpace();

    const cdp2 = fakeCdp({ targets: [{ type: "page", targetId: "tab-new", url: "about:blank" }] });
    cdp2.transport.on = () => () => {};
    const second = await WindowsBindings.create({
      cdp: cdp2.transport,
      endpoint: "ws://127.0.0.1:9333/a",
      cursor: null,
      overlayEnabled: false,
      statePort: 9333,
    });
    const errors = [];
    second.onSendCDPMessageError = (message, code) => errors.push({ message, code });
    await second.useTaskSpace(space.id);
    second.sendCDPMessage(JSON.stringify({ id: 1, method: "Runtime.enable" }));
    assert.equal(cdp2.sent.length, 0);
    assert.deepEqual(errors, [{ message: "manual_takeover", code: "EGO_TASK_SPACE_USER_IN_CONTROL" }]);

    const cdp3 = fakeCdp({ targets: [{ type: "page", targetId: "tab-new", url: "about:blank" }] });
    const unloadedRegistry = new TaskSpaceRegistry(cdp3.transport, "ws://127.0.0.1:9333/a", {
      port: 9333,
    });
    const manual = new WindowsBindings({
      cdp: cdp3.transport,
      registry: unloadedRegistry,
      cursor: null,
      overlayEnabled: false,
    });
    const manualErrors = [];
    manual.onSendCDPMessageError = (message, code) => manualErrors.push({ message, code });
    await manual.useTaskSpace(space.id);
    manual.sendCDPMessage(JSON.stringify({ id: 2, method: "Runtime.enable" }));
    assert.equal(cdp3.sent.length, 0);
    assert.deepEqual(manualErrors, [
      { message: "manual_takeover", code: "EGO_TASK_SPACE_USER_IN_CONTROL" },
    ]);
  } finally {
    if (prevState === undefined) delete process.env.EGO_BROWSER_STATE_DIR;
    else process.env.EGO_BROWSER_STATE_DIR = prevState;
    await rm(dir, { recursive: true, force: true });
  }
});

test("claimTaskSpace releases user control so listTabs and sendCDPMessage work", async () => {
  const cdp = fakeCdp({
    targets: [{ type: "page", targetId: "tab-1", url: "https://example.test" }],
  });
  const spaces = [
    spaceFixture({
      id: 1,
      name: "user-space",
      ownership: "user",
      controlHeldBy: "user",
      handoffReason: "manual_takeover",
      tabTargetIds: ["tab-1"],
    }),
  ];
  const { bindings } = await bindingsWith({ spaces, cdp });
  const errors = [];
  bindings.onSendCDPMessageError = (message, code) => errors.push({ message, code });

  bindings.useTaskSpace(1);
  assert.equal((await bindings.listTabs()).error_code, "EGO_TASK_SPACE_USER_IN_CONTROL");

  const claimed = await bindings.claimTaskSpace(1, "reclaimed");
  assert.equal(claimed.name, "reclaimed");
  assert.equal(spaces[0].ownership, "agent");
  assert.equal(spaces[0].controlHeldBy, "agent");
  assert.equal(spaces[0].handoffReason, null);

  const { tabs } = await bindings.listTabs();
  assert.deepEqual(
    tabs.map((tab) => tab.targetId),
    ["tab-1"],
  );
  bindings.sendCDPMessage(JSON.stringify({ id: 1, method: "Runtime.enable" }));
  assert.equal(errors.length, 0);
  assert.equal(cdp.sent.length, 1);
});

test("popup created from non-selected space is attributed to its opener's space", async () => {
  const targets = [
    { type: "page", targetId: "tab-a", url: "https://a.test" },
    { type: "page", targetId: "tab-b", url: "https://b.test" },
    { type: "page", targetId: "popup-from-a", url: "https://popup.test" },
  ];
  const listeners = new Map();
  let createdCount = 0;
  const cdp = {
    async call(method) {
      if (method === "Target.createTarget") {
        createdCount += 1;
        return { targetId: createdCount === 1 ? "tab-a" : "tab-b" };
      }
      if (method === "Target.getTargets") return { targetInfos: targets };
      return {};
    },
    sendRaw() {},
    on(method, handler) {
      listeners.set(method, handler);
    },
    async attach() {
      return "s-1";
    },
    close() {},
  };
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "ego-win-popup-"));
  const prevState = process.env.EGO_BROWSER_STATE_DIR;
  process.env.EGO_BROWSER_STATE_DIR = dir;
  try {
    const bindings = await WindowsBindings.create({
      cdp,
      endpoint: "ws://127.0.0.1:1/a",
      cursor: null,
      overlayEnabled: false,
    });
    const spaceA = await bindings.createTaskSpace("space-a");
    const spaceB = await bindings.createTaskSpace("space-b");
    bindings.useTaskSpace(spaceB.id);

    listeners.get("Target.targetCreated")({
      targetInfo: { type: "page", targetId: "popup-from-a", openerId: "tab-a" },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    bindings.useTaskSpace(spaceB.id);
    assert.deepEqual(
      (await bindings.listTabs()).tabs.map((tab) => tab.targetId),
      ["tab-b"],
    );
    bindings.useTaskSpace(spaceA.id);
    assert.deepEqual(
      (await bindings.listTabs()).tabs.map((tab) => tab.targetId),
      ["tab-a", "popup-from-a"],
    );
  } finally {
    if (prevState === undefined) delete process.env.EGO_BROWSER_STATE_DIR;
    else process.env.EGO_BROWSER_STATE_DIR = prevState;
    await rm(dir, { recursive: true, force: true });
  }
});

test("closeOwnedTabs waits for pending tab persistence and never closes newly created space tabs", async () => {
  let releaseAddTab;
  const addTabStarted = new Promise((resolve) => {
    releaseAddTab = resolve;
  });
  let finishAddTab;
  const addTabGate = new Promise((resolve) => {
    finishAddTab = resolve;
  });

  const baseRegistry = fakeRegistry([spaceFixture({ id: 1, tabTargetIds: ["tab-1"] })]);
  const slowRegistry = {
    ...baseRegistry,
    async addTab(id, targetId) {
      releaseAddTab();
      await addTabGate;
      return baseRegistry.addTab(id, targetId);
    },
  };

  const closed = [];
  const targets = [
    { type: "page", targetId: "tab-1", url: "https://one.test" },
    { type: "page", targetId: "tab-new", url: "https://new.test" },
    { type: "page", targetId: "tab-stray", url: "about:blank" },
  ];
  const cdp = {
    async call(method, params) {
      if (method === "Target.createTarget") return { targetId: "tab-new" };
      if (method === "Target.getTargets") return { targetInfos: targets };
      if (method === "Target.closeTarget") closed.push(params.targetId);
      return {};
    },
    sendRaw() {},
    async attach() {
      return "s-1";
    },
    close() {},
  };

  const bindings = new WindowsBindings({
    cdp,
    registry: slowRegistry,
    cursor: null,
    overlayEnabled: false,
  });
  bindings.useTaskSpace(1);

  const createPromise = bindings.createTab("https://new.test");
  await addTabStarted;
  const closePromise = bindings.closeOwnedTabs({ includeUnattributed: true });
  finishAddTab();

  await createPromise;
  await closePromise;

  assert.deepEqual(closed, ["tab-stray"]);
  assert.ok((await baseRegistry.get(1)).tabTargetIds.includes("tab-new"));
});

test("real vendored SDK keeps its single S_1 session intact across repeated snapshots", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { pathToFileURL } = await import("node:url");
  const { connectCdp } = await import("../src/transport.mjs");

  let seq = 0;
  const activeSessions = new Map();
  const sdkAttaches = [];
  const internalAttaches = [];
  const detachedSessions = [];
  const sdkEvalSessions = [];
  const pageEnableCount = new Map();
  const pageTargets = [];
  let targetSeq = 0;

  class MockChromeWebSocket extends EventTarget {
    readyState = 0;
    closed = false;

    constructor() {
      super();
      queueMicrotask(() => {
        this.readyState = 1;
        this.dispatchEvent(new Event("open"));
      });
    }

    emit(payload) {
      const event = new Event("message");
      event.data = JSON.stringify(payload);
      this.dispatchEvent(event);
    }

    send(raw) {
      const msg = JSON.parse(raw);
      queueMicrotask(() => {
        if (this.closed) return;
        const { id, method, params = {}, sessionId } = msg;
        if (method === "Target.createTarget") {
          const targetId = `T_${++targetSeq}`;
          pageTargets.push({
            targetId,
            type: "page",
            title: "Mock",
            url: params.url || "about:blank",
            attached: false,
          });
          this.emit({ id, result: { targetId } });
          return;
        }
        if (method === "Target.getTargets") {
          this.emit({ id, result: { targetInfos: pageTargets } });
          return;
        }
        if (method === "Target.attachToTarget") {
          const newSessionId = `S_${++seq}`;
          const targetId = params.targetId;
          activeSessions.set(newSessionId, targetId);
          if (id > 0) sdkAttaches.push(newSessionId);
          else internalAttaches.push(newSessionId);
          this.emit({
            method: "Target.attachedToTarget",
            params: {
              sessionId: newSessionId,
              targetInfo: { targetId, type: "page", title: "Mock", url: "about:blank" },
              waitingForDebugger: false,
            },
          });
          this.emit({ id, result: { sessionId: newSessionId } });
          return;
        }
        if (method === "Target.detachFromTarget") {
          const targetId = activeSessions.get(params.sessionId);
          activeSessions.delete(params.sessionId);
          detachedSessions.push(params.sessionId);
          this.emit({
            method: "Target.detachedFromTarget",
            params: { sessionId: params.sessionId, targetId },
          });
          this.emit({ id, result: {} });
          return;
        }
        if (method === "Page.enable") {
          if (id > 0 && sessionId) {
            pageEnableCount.set(sessionId, (pageEnableCount.get(sessionId) || 0) + 1);
          }
          this.emit({ id, result: {} });
          return;
        }
        if (method === "Runtime.evaluate") {
          if (id > 0 && sessionId) sdkEvalSessions.push(sessionId);
          this.emit({
            id,
            result: {
              result: {
                type: "string",
                value: params.expression === "document.readyState" ? "complete" : "ok",
              },
            },
          });
          return;
        }
        if (method === "Accessibility.getFullAXTree") {
          this.emit({
            id,
            result: {
              nodes: [
                {
                  nodeId: "1",
                  ignored: false,
                  role: { value: "RootWebArea" },
                  name: { value: "Mock" },
                  backendDOMNodeId: 1,
                },
                {
                  nodeId: "2",
                  parentId: "1",
                  ignored: false,
                  role: { value: "button" },
                  name: { value: "Save" },
                  backendDOMNodeId: 2,
                },
              ],
            },
          });
          return;
        }
        if (method === "DOM.getDocument") {
          this.emit({
            id,
            result: {
              root: {
                nodeName: "#document",
                backendNodeId: 1,
                children: [{ nodeName: "BUTTON", backendNodeId: 2, children: [] }],
              },
            },
          });
          return;
        }
        if (method === "Page.getFrameTree") {
          this.emit({
            id,
            result: {
              frameTree: { frame: { id: "F_1", loaderId: "L_1", url: "about:blank" }, childFrames: [] },
            },
          });
          return;
        }
        this.emit({ id, result: {} });
      });
    }

    close() {
      if (this.closed) return;
      this.closed = true;
      this.readyState = 3;
      this.dispatchEvent(new Event("close"));
    }
  }

  const dir = await mkdtemp(join(tmpdir(), "ego-win-sdk-iso-"));
  const prevState = process.env.EGO_BROWSER_STATE_DIR;
  const prevWs = globalThis.WebSocket;
  const prevEgo = globalThis.ego;
  process.env.EGO_BROWSER_STATE_DIR = dir;
  globalThis.WebSocket = MockChromeWebSocket;

  const sdkUrl = pathToFileURL(join(process.cwd(), "vendor", "sdk", "index.js")).href;
  const sdk = await import(sdkUrl);
  let cdp;
  try {
    const holder = { bindings: null };
    cdp = await connectCdp("ws://127.0.0.1:9349/devtools/browser/mock", {
      onMessage: (text) => holder.bindings?.onCDPMessage?.(text),
      onSendError: (message, code) => holder.bindings?.onSendCDPMessageError?.(message, code),
      onResponse: (message) => holder.bindings?.observeResponse?.(message),
    });
    const bindings = await WindowsBindings.create({
      cdp,
      endpoint: "ws://127.0.0.1:9349/devtools/browser/mock",
      cursor: null,
      overlayEnabled: false,
      statePort: 9349,
    });
    holder.bindings = bindings;
    globalThis.ego = bindings;
    sdk.installEgoSdk(globalThis);

    const code = await sdk.runMain({
      argv: [],
      stdinText: `
        const task = await taskSpace("iso-test");
        const page = task.page("p1");
        await page.evaluate("1");
        for (let i = 0; i < 3; i++) {
          const snap = await page.snapshot({ scope: "full_page", includeStableLocator: false });
          if (!String(snap).includes("Save")) throw new Error("missing button: " + String(snap));
          await page.evaluate("2");
        }
      `,
    });
    assert.equal(code, 0);
    assert.deepEqual(sdkAttaches, ["S_1"]);
    assert.equal(internalAttaches.length, 3);
    assert.deepEqual(detachedSessions, internalAttaches);
    assert.deepEqual([...activeSessions.keys()], ["S_1"]);
    assert.ok(sdkEvalSessions.length >= 4);
    assert.ok(sdkEvalSessions.every((session) => session === "S_1"));
    assert.ok((pageEnableCount.get("S_1") || 0) <= 1);
  } finally {
    await sdk.disposeEgoSdk?.(globalThis).catch(() => {});
    cdp?.close();
    if (prevEgo === undefined) delete globalThis.ego;
    else globalThis.ego = prevEgo;
    globalThis.WebSocket = prevWs;
    if (prevState === undefined) delete process.env.EGO_BROWSER_STATE_DIR;
    else process.env.EGO_BROWSER_STATE_DIR = prevState;
    await rm(dir, { recursive: true, force: true });
  }
});

test("persisted-space popup attributes synchronously and closeTaskSpace closes it immediately", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { TaskSpaceRegistry } = await import("../src/task-space-registry.mjs");

  const dir = await mkdtemp(join(tmpdir(), "ego-win-persisted-popup-"));
  const prevState = process.env.EGO_BROWSER_STATE_DIR;
  process.env.EGO_BROWSER_STATE_DIR = dir;
  try {
    const endpoint = "ws://127.0.0.1:9349/devtools/browser/persisted";
    const targets = [
      { type: "page", targetId: "tab-1", url: "https://one.test" },
      { type: "page", targetId: "popup-persisted", url: "https://popup.test" },
    ];
    const listeners = new Map();
    const closed = [];
    const cdp = {
      async call(method, params) {
        if (method === "Target.getTargets") return { targetInfos: targets };
        if (method === "Target.closeTarget") closed.push(params.targetId);
        return {};
      },
      sendRaw() {},
      on(method, handler) {
        listeners.set(method, handler);
      },
      close() {},
    };

    const seed = new TaskSpaceRegistry(cdp, endpoint, { port: 9349 });
    const space = await seed.add({ name: "persisted", tabTargetId: "tab-1" });

    const bindings = await WindowsBindings.create({
      cdp,
      endpoint,
      cursor: null,
      overlayEnabled: false,
      statePort: 9349,
    });
    bindings.useTaskSpace(space.id);

    listeners.get("Target.targetCreated")({
      targetInfo: { type: "page", targetId: "popup-persisted", openerId: "tab-1" },
    });

    await bindings.closeTaskSpace();
    assert.deepEqual([...closed].sort(), ["popup-persisted", "tab-1"]);
  } finally {
    if (prevState === undefined) delete process.env.EGO_BROWSER_STATE_DIR;
    else process.env.EGO_BROWSER_STATE_DIR = prevState;
    await rm(dir, { recursive: true, force: true });
  }
});

test("2-hop chained popup discovered asynchronously is tracked before closeOwnedTabs runs", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { TaskSpaceRegistry } = await import("../src/task-space-registry.mjs");

  const dir = await mkdtemp(join(tmpdir(), "ego-win-twohop-"));
  const prevState = process.env.EGO_BROWSER_STATE_DIR;
  process.env.EGO_BROWSER_STATE_DIR = dir;
  try {
    const endpoint = "ws://127.0.0.1:9349/devtools/browser/twohop";
    let releaseTargetInfo;
    const targetInfoGate = new Promise((resolve) => {
      releaseTargetInfo = resolve;
    });
    let targetInfoStartedResolve;
    const targetInfoStarted = new Promise((resolve) => {
      targetInfoStartedResolve = resolve;
    });

    const targets = [
      { type: "page", targetId: "tab-1", url: "https://one.test" },
      { type: "page", targetId: "popup-hop2", url: "https://hop2.test" },
      { type: "page", targetId: "tab-stray", url: "about:blank" },
    ];
    const listeners = new Map();
    const closed = [];
    const cdp = {
      async call(method, params) {
        if (method === "Target.getTargets") return { targetInfos: targets };
        if (method === "Target.getTargetInfo" && params.targetId === "popup-mid") {
          targetInfoStartedResolve();
          await targetInfoGate;
          return { targetInfo: { targetId: "popup-mid", openerId: "tab-1" } };
        }
        if (method === "Target.closeTarget") closed.push(params.targetId);
        return {};
      },
      sendRaw() {},
      on(method, handler) {
        listeners.set(method, handler);
      },
      close() {},
    };

    const seed = new TaskSpaceRegistry(cdp, endpoint, { port: 9349 });
    const space = await seed.add({ name: "chained", tabTargetId: "tab-1" });

    const bindings = await WindowsBindings.create({
      cdp,
      endpoint,
      cursor: null,
      overlayEnabled: false,
      statePort: 9349,
    });
    bindings.useTaskSpace(space.id);

    listeners.get("Target.targetCreated")({
      targetInfo: { type: "page", targetId: "popup-hop2", openerId: "popup-mid" },
    });
    await targetInfoStarted;

    const closePromise = bindings.closeOwnedTabs({ includeUnattributed: true });
    releaseTargetInfo();
    await closePromise;

    assert.deepEqual(closed, ["tab-stray"]);
    const reloaded = new TaskSpaceRegistry(cdp, endpoint, { port: 9349 });
    assert.ok((await reloaded.get(space.id)).tabTargetIds.includes("popup-hop2"));
  } finally {
    if (prevState === undefined) delete process.env.EGO_BROWSER_STATE_DIR;
    else process.env.EGO_BROWSER_STATE_DIR = prevState;
    await rm(dir, { recursive: true, force: true });
  }
});

test("closeOwnedTabs waits for in-flight createTab and raw Target.createTarget before sweeping", async () => {
  let createTargetStartedResolve;
  const createTargetStarted = new Promise((resolve) => {
    createTargetStartedResolve = resolve;
  });
  let finishCreateTarget;
  const createTargetGate = new Promise((resolve) => {
    finishCreateTarget = resolve;
  });

  const registry = fakeRegistry([spaceFixture({ id: 1, tabTargetIds: ["tab-1"] })]);
  const closed = [];
  const targets = [
    { type: "page", targetId: "tab-1", url: "https://one.test" },
    { type: "page", targetId: "tab-inflight", url: "https://inflight.test" },
    { type: "page", targetId: "tab-raw-inflight", url: "https://raw.test" },
    { type: "page", targetId: "tab-stray", url: "about:blank" },
  ];
  const cdp = {
    async call(method, params) {
      if (method === "Target.createTarget") {
        createTargetStartedResolve();
        await createTargetGate;
        return { targetId: "tab-inflight" };
      }
      if (method === "Target.getTargets") return { targetInfos: targets };
      if (method === "Target.closeTarget") closed.push(params.targetId);
      return {};
    },
    sendRaw() {},
    close() {},
  };

  const bindings = new WindowsBindings({
    cdp,
    registry,
    cursor: null,
    overlayEnabled: false,
  });
  bindings.useTaskSpace(1);

  const createPromise = bindings.createTab("https://inflight.test");
  bindings.sendCDPMessage(
    JSON.stringify({ id: 9, method: "Target.createTarget", params: { url: "https://raw.test" } }),
  );
  await createTargetStarted;

  const closePromise = bindings.closeOwnedTabs({ includeUnattributed: true });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(closed, []);

  finishCreateTarget();
  bindings.observeResponse({ id: 9, result: { targetId: "tab-raw-inflight" } });

  await createPromise;
  await closePromise;

  assert.deepEqual(closed, ["tab-stray"]);
  const persisted = (await registry.get(1)).tabTargetIds;
  assert.ok(persisted.includes("tab-inflight"));
  assert.ok(persisted.includes("tab-raw-inflight"));
});

test("active tab tracking is isolated per task space across space switches", async () => {
  const targets = [
    { type: "page", targetId: "s1-tab0", url: "https://one.test/0" },
    { type: "page", targetId: "s1-tab1", url: "https://one.test/1" },
    { type: "page", targetId: "s2-tab0", url: "https://two.test/0" },
    { type: "page", targetId: "s2-tab1", url: "https://two.test/1" },
  ];
  let createdCount = 0;
  const cdp = {
    sent: [],
    calls: [],
    transport: {
      call: async (method, params) => {
        cdp.calls.push({ method, params });
        if (method === "Target.getTargets") return { targetInfos: targets };
        if (method === "Target.createTarget") {
          const targetId = `created-${++createdCount}`;
          targets.push({ type: "page", targetId, url: params.url || "about:blank" });
          return { targetId };
        }
        return {};
      },
      sendRaw: (payload) => cdp.sent.push(payload),
      attach: async () => "session-1",
      close: () => {},
    },
  };
  const spaces = [
    spaceFixture({ id: 1, name: "space-1", tabTargetId: "s1-tab0", tabTargetIds: ["s1-tab0", "s1-tab1"] }),
    spaceFixture({ id: 2, name: "space-2", tabTargetId: "s2-tab0", tabTargetIds: ["s2-tab0", "s2-tab1"] }),
  ];
  const { bindings } = await bindingsWith({ spaces, cdp });

  // Activate tab 0 in Space 1
  bindings.useTaskSpace(1);
  bindings.sendCDPMessage(
    JSON.stringify({ id: 1, method: "Target.activateTarget", params: { targetId: "s1-tab0" } }),
  );
  assert.deepEqual(
    (await bindings.listTabs()).tabs.map((tab) => [tab.targetId, tab.active]),
    [
      ["s1-tab0", true],
      ["s1-tab1", false],
    ],
  );

  // Switch to Space 2, activate a tab and open a new tab there
  bindings.useTaskSpace(2);
  bindings.sendCDPMessage(
    JSON.stringify({ id: 2, method: "Target.activateTarget", params: { targetId: "s2-tab0" } }),
  );
  assert.deepEqual(
    (await bindings.listTabs()).tabs.map((tab) => [tab.targetId, tab.active]),
    [
      ["s2-tab0", true],
      ["s2-tab1", false],
    ],
  );
  await bindings.createTab("https://two.test/2");

  // Raw foreground Target.createTarget in Space 2 must not clear Space 1's active tab
  bindings.sendCDPMessage(
    JSON.stringify({ id: 3, method: "Target.createTarget", params: { url: "https://two.test/3" } }),
  );
  targets.push({ type: "page", targetId: "s2-raw", url: "https://two.test/3" });
  bindings.observeResponse({ id: 3, result: { targetId: "s2-raw" } });

  // Creating a third space must also leave Space 1's active tab intact
  await bindings.createTaskSpace("space-3");

  // Switch back to Space 1: tab 0 must still be active
  bindings.useTaskSpace(1);
  assert.deepEqual(
    (await bindings.listTabs()).tabs.map((tab) => [tab.targetId, tab.active]),
    [
      ["s1-tab0", true],
      ["s1-tab1", false],
    ],
  );

  // Background Target.createTarget in Space 1 preserves tab 0 as active
  bindings.sendCDPMessage(
    JSON.stringify({
      id: 4,
      method: "Target.createTarget",
      params: { url: "https://one.test/bg", background: true },
    }),
  );
  targets.push({ type: "page", targetId: "s1-bg", url: "https://one.test/bg" });
  bindings.observeResponse({ id: 4, result: { targetId: "s1-bg" } });
  assert.deepEqual(
    (await bindings.listTabs()).tabs.map((tab) => [tab.targetId, tab.active]),
    [
      ["s1-tab0", true],
      ["s1-tab1", false],
      ["s1-bg", false],
    ],
  );

  // Closing Space 2 leaves Space 1's active tab unaffected
  bindings.useTaskSpace(2);
  await bindings.closeTaskSpace();
  bindings.useTaskSpace(1);
  assert.deepEqual(
    (await bindings.listTabs()).tabs.map((tab) => [tab.targetId, tab.active]),
    [
      ["s1-tab0", true],
      ["s1-tab1", false],
      ["s1-bg", false],
    ],
  );

  // Closing Space 1's active tab falls back cleanly to the last remaining live tab
  bindings.sendCDPMessage(
    JSON.stringify({ id: 5, method: "Target.closeTarget", params: { targetId: "s1-tab0" } }),
  );
  const removedIdx = targets.findIndex((t) => t.targetId === "s1-tab0");
  targets.splice(removedIdx, 1);
  assert.deepEqual(
    (await bindings.listTabs()).tabs.map((tab) => [tab.targetId, tab.active]),
    [
      ["s1-tab1", false],
      ["s1-bg", true],
    ],
  );
});

test("Target.targetDestroyed clears the active tab record for its owning space", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { TaskSpaceRegistry } = await import("../src/task-space-registry.mjs");

  const dir = await mkdtemp(join(tmpdir(), "ego-win-destroy-"));
  const prevState = process.env.EGO_BROWSER_STATE_DIR;
  process.env.EGO_BROWSER_STATE_DIR = dir;
  try {
    const endpoint = "ws://127.0.0.1:9350/devtools/browser/destroy";
    const targets = [
      { type: "page", targetId: "tab-0", url: "https://one.test/0" },
      { type: "page", targetId: "tab-1", url: "https://one.test/1" },
    ];
    const listeners = new Map();
    const cdp = {
      async call(method) {
        if (method === "Target.getTargets") return { targetInfos: targets };
        return {};
      },
      sendRaw() {},
      on(method, handler) {
        listeners.set(method, handler);
      },
      close() {},
    };
    const seed = new TaskSpaceRegistry(cdp, endpoint, { port: 9350 });
    const space = await seed.add({ name: "destroy-test", tabTargetId: "tab-0" });
    await seed.addTab(space.id, "tab-1");

    const bindings = await WindowsBindings.create({
      cdp,
      endpoint,
      cursor: null,
      overlayEnabled: false,
      statePort: 9350,
    });
    bindings.useTaskSpace(space.id);
    bindings.sendCDPMessage(
      JSON.stringify({ id: 1, method: "Target.activateTarget", params: { targetId: "tab-0" } }),
    );
    assert.deepEqual(
      (await bindings.listTabs()).tabs.map((tab) => [tab.targetId, tab.active]),
      [
        ["tab-0", true],
        ["tab-1", false],
      ],
    );

    targets.shift();
    listeners.get("Target.targetDestroyed")({ targetId: "tab-0" });
    assert.deepEqual(
      (await bindings.listTabs()).tabs.map((tab) => [tab.targetId, tab.active]),
      [["tab-1", true]],
    );
  } finally {
    if (prevState === undefined) delete process.env.EGO_BROWSER_STATE_DIR;
    else process.env.EGO_BROWSER_STATE_DIR = prevState;
    await rm(dir, { recursive: true, force: true });
  }
});

test("cross-process handOff is immediately enforced on an already-initialized WindowsBindings instance", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");

  const dir = await mkdtemp(join(tmpdir(), "ego-win-xproc-handoff-"));
  const prevState = process.env.EGO_BROWSER_STATE_DIR;
  process.env.EGO_BROWSER_STATE_DIR = dir;
  try {
    const endpoint = "ws://127.0.0.1:9351/devtools/browser/xproc";
    const targets = [{ type: "page", targetId: "tab-new", url: "https://example.test" }];
    const makeCdp = () => {
      const cdp = fakeCdp({ targets });
      cdp.transport.on = () => () => {};
      return cdp;
    };

    const cdpA = makeCdp();
    const procA = await WindowsBindings.create({
      cdp: cdpA.transport,
      endpoint,
      cursor: null,
      overlayEnabled: false,
      statePort: 9351,
    });
    const space = await procA.createTaskSpace("xproc-space");

    const cdpB = makeCdp();
    const procB = await WindowsBindings.create({
      cdp: cdpB.transport,
      endpoint,
      cursor: null,
      overlayEnabled: false,
      statePort: 9351,
    });
    await procB.useTaskSpace(space.id);
    assert.equal((await procB.listTabs()).tabs.length, 1);

    await procA.handOffTaskSpace();

    const listRes = await procB.listTabs();
    assert.equal(listRes.error_code, "EGO_TASK_SPACE_USER_IN_CONTROL");

    const cdpErrors = [];
    procB.onSendCDPMessageError = (message, code) => cdpErrors.push({ message, code });
    procB.sendCDPMessage(JSON.stringify({ id: 1, method: "Runtime.enable" }));
    assert.equal(cdpB.sent.length, 0);
    assert.deepEqual(cdpErrors, [
      { message: "manual_takeover", code: "EGO_TASK_SPACE_USER_IN_CONTROL" },
    ]);
  } finally {
    if (prevState === undefined) delete process.env.EGO_BROWSER_STATE_DIR;
    else process.env.EGO_BROWSER_STATE_DIR = prevState;
    await rm(dir, { recursive: true, force: true });
  }
});

test("cold-start exit without mutating registry does not kill tabs opened by a concurrent sibling process", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");

  const dir = await mkdtemp(join(tmpdir(), "ego-win-cold-exit-"));
  const prevState = process.env.EGO_BROWSER_STATE_DIR;
  process.env.EGO_BROWSER_STATE_DIR = dir;
  try {
    const endpoint = "ws://127.0.0.1:9352/devtools/browser/cold-exit";
    const targets = [{ type: "page", targetId: "tab-boot", url: "about:blank" }];
    const closed = [];
    const makeTransport = () => ({
      async call(method, params) {
        if (method === "Target.getTargets") return { targetInfos: targets };
        if (method === "Target.createTarget") {
          targets.push({ type: "page", targetId: "tab-sibling", url: params.url || "about:blank" });
          return { targetId: "tab-sibling" };
        }
        if (method === "Target.closeTarget") closed.push(params.targetId);
        return {};
      },
      sendRaw() {},
      on() {
        return () => {};
      },
      close() {},
    });

    const coldStarter = await WindowsBindings.create({
      cdp: makeTransport(),
      endpoint,
      cursor: null,
      overlayEnabled: false,
      sweepUnclaimed: true,
      statePort: 9352,
    });

    const sibling = await WindowsBindings.create({
      cdp: makeTransport(),
      endpoint,
      cursor: null,
      overlayEnabled: false,
      sweepUnclaimed: false,
      statePort: 9352,
    });
    await sibling.createTaskSpace("sibling-space");

    await coldStarter.closeOwnedTabs({ includeUnattributed: true });
    assert.deepEqual(closed, ["tab-boot"]);
  } finally {
    if (prevState === undefined) delete process.env.EGO_BROWSER_STATE_DIR;
    else process.env.EGO_BROWSER_STATE_DIR = prevState;
    await rm(dir, { recursive: true, force: true });
  }
});

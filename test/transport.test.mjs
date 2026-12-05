import test from "node:test";
import assert from "node:assert/strict";

import { connectCdp } from "../src/transport.mjs";

class FakeWebSocket extends EventTarget {
  static nextFactory = null;
  readyState = 0;
  sent = [];
  closed = false;

  constructor(url) {
    super();
    this.url = url;
    const hooks = FakeWebSocket.nextFactory?.(this, url) || {};
    this._onSend = hooks.onSend;
    queueMicrotask(() => {
      if (hooks.failConnect) {
        this.readyState = 3;
        const event = new Event("error");
        event.message = hooks.failMessage || "connection refused";
        this.dispatchEvent(event);
        return;
      }
      this.readyState = 1;
      this.dispatchEvent(new Event("open"));
    });
  }

  send(...args) {
    if (args.length !== 1) {
      throw new Error(`expected 1 argument to WHATWG WebSocket.send, got ${args.length}`);
    }
    this.sent.push(args[0]);
    if (this._onSend) this._onSend(args[0], this);
  }

  emitMessage(data) {
    const event = new Event("message");
    event.data = data;
    this.dispatchEvent(event);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }
}

async function withFakeWebSocket(factory, body) {
  const original = globalThis.WebSocket;
  FakeWebSocket.nextFactory = factory;
  globalThis.WebSocket = FakeWebSocket;
  try {
    return await body();
  } finally {
    FakeWebSocket.nextFactory = null;
    globalThis.WebSocket = original;
  }
}

test("connectCdp wraps ErrorEvent failures in a real Error", async () => {
  await withFakeWebSocket(
    () => ({ failConnect: true, failMessage: "ECONNREFUSED 127.0.0.1:9333" }),
    async () => {
      await assert.rejects(
        () => connectCdp("ws://127.0.0.1:9333/devtools/browser/x"),
        (error) => error instanceof Error && /ECONNREFUSED/.test(error.message),
      );
    },
  );
});

test("call resolves responses, dispatches events, and clears timers on sync send error", async () => {
  let socketRef;
  await withFakeWebSocket(
    (socket) => {
      socketRef = socket;
      return {
        onSend(raw) {
          const parsed = JSON.parse(raw);
          if (parsed.method === "Boom.sync") throw new Error("socket broken");
          if (parsed.method === "Browser.getVersion") {
            queueMicrotask(() => {
              socket.emitMessage(JSON.stringify({ id: parsed.id, result: { product: "Chrome/1" } }));
            });
          }
        },
      };
    },
    async () => {
      const events = [];
      const cdp = await connectCdp("ws://127.0.0.1:9333/a");
      const unsubscribe = cdp.on("Target.targetCreated", (params) => events.push(params));

      const version = await cdp.call("Browser.getVersion");
      assert.equal(version.product, "Chrome/1");

      socketRef.emitMessage(
        JSON.stringify({ method: "Target.targetCreated", params: { targetInfo: { targetId: "t1" } } }),
      );
      assert.deepEqual(events, [{ targetInfo: { targetId: "t1" } }]);
      unsubscribe();

      await assert.rejects(() => cdp.call("Boom.sync", {}, { timeout: 60000 }), /socket broken/);
      cdp.close();
    },
  );
});

test("sendRaw catches sync send throws and reports unavailable closed sockets", async () => {
  const sendErrors = [];
  await withFakeWebSocket(
    () => ({
      onSend() {
        throw new Error("write failed");
      },
    }),
    async () => {
      const cdp = await connectCdp("ws://127.0.0.1:9333/a", {
        onSendError: (message, code) => sendErrors.push({ message, code }),
      });
      cdp.sendRaw('{"id":1,"method":"Page.enable"}');
      cdp.close();
      cdp.sendRaw('{"id":2,"method":"Page.enable"}');
      assert.deepEqual(sendErrors, [
        { message: "write failed", code: "EGO_CDP_SEND_FAILED" },
        { message: "CDP channel unavailable", code: "EGO_CDP_CHANNEL_UNAVAILABLE" },
      ]);
    },
  );
});

test("call propagates CDP errors and rejects pending requests on close", async () => {
  let socketRef;
  await withFakeWebSocket(
    (socket) => {
      socketRef = socket;
      return {
        onSend(raw) {
          const parsed = JSON.parse(raw);
          if (parsed.method === "Target.fail") {
            queueMicrotask(() => {
              socket.emitMessage(
                JSON.stringify({
                  id: parsed.id,
                  error: { code: -32000, message: "No target", data: "missing" },
                }),
              );
            });
          }
        },
      };
    },
    async () => {
      const cdp = await connectCdp("ws://127.0.0.1:9333/a");
      await assert.rejects(
        () => cdp.call("Target.fail"),
        (error) => error.code === -32000 && error.data === "missing" && /No target/.test(error.message),
      );
      const pending = cdp.call("Target.hang", {}, { timeout: 60000 });
      socketRef.close();
      await assert.rejects(() => pending, /CDP socket closed/);
    },
  );
});

test("connectCdp isolates internal attach/detach and session events from SDK callbacks", async () => {
  let seq = 0;
  const activeSessions = new Map();
  let socketRef;
  await withFakeWebSocket(
    (socket) => {
      socketRef = socket;
      return {
        onSend(raw) {
          const parsed = JSON.parse(raw);
          if (parsed.method === "Target.attachToTarget") {
            const sessionId = `S_${++seq}`;
            const targetId = parsed.params.targetId;
            activeSessions.set(sessionId, targetId);
            queueMicrotask(() => {
              if (targetId === "tab-resp-first") {
                socket.emitMessage(JSON.stringify({ id: parsed.id, result: { sessionId } }));
                socket.emitMessage(
                  JSON.stringify({
                    method: "Target.attachedToTarget",
                    params: {
                      sessionId,
                      targetInfo: { targetId, type: "page" },
                      waitingForDebugger: false,
                    },
                  }),
                );
                return;
              }
              socket.emitMessage(
                JSON.stringify({
                  method: "Target.attachedToTarget",
                  params: {
                    sessionId,
                    targetInfo: { targetId, type: "page" },
                    waitingForDebugger: false,
                  },
                }),
              );
              socket.emitMessage(JSON.stringify({ id: parsed.id, result: { sessionId } }));
            });
            return;
          }
          if (parsed.method === "Target.detachFromTarget") {
            const sessionId = parsed.params.sessionId;
            const targetId = activeSessions.get(sessionId);
            activeSessions.delete(sessionId);
            queueMicrotask(() => {
              socket.emitMessage(
                JSON.stringify({
                  method: "Target.detachedFromTarget",
                  params: { sessionId, targetId },
                }),
              );
              socket.emitMessage(JSON.stringify({ id: parsed.id, result: {} }));
            });
          }
        },
      };
    },
    async () => {
      const sdkMessages = [];
      const cdp = await connectCdp("ws://127.0.0.1:9333/a", {
        onMessage: (text) => sdkMessages.push(JSON.parse(text)),
      });

      cdp.sendRaw(
        JSON.stringify({
          id: 1,
          method: "Target.attachToTarget",
          params: { targetId: "tab-1", flatten: true },
        }),
      );
      const internalSession = await cdp.attach("tab-1");
      assert.equal(internalSession, "S_2");

      socketRef.emitMessage(
        JSON.stringify({
          method: "DOM.documentUpdated",
          sessionId: internalSession,
          params: {},
        }),
      );
      socketRef.emitMessage(
        JSON.stringify({
          method: "Target.attachedToTarget",
          sessionId: "S_1",
          params: {
            sessionId: "S_auto_iframe",
            targetInfo: { targetId: "iframe-1", type: "iframe" },
            waitingForDebugger: false,
          },
        }),
      );

      await cdp.call("Target.detachFromTarget", { sessionId: internalSession });

      const respFirstSession = await cdp.attach("tab-resp-first");
      assert.equal(respFirstSession, "S_3");
      await cdp.call("Target.detachFromTarget", { sessionId: respFirstSession });

      const seenMethods = sdkMessages.map((msg) => ({
        id: msg.id,
        method: msg.method,
        sessionId: msg.sessionId,
        paramSession: msg.params?.sessionId,
      }));
      assert.ok(
        seenMethods.some(
          (item) => item.method === "Target.attachedToTarget" && item.paramSession === "S_1",
        ),
      );
      assert.ok(
        seenMethods.some(
          (item) =>
            item.method === "Target.attachedToTarget" &&
            item.sessionId === "S_1" &&
            item.paramSession === "S_auto_iframe",
        ),
      );
      assert.equal(
        seenMethods.some(
          (item) =>
            item.paramSession === internalSession ||
            item.sessionId === internalSession ||
            item.paramSession === respFirstSession ||
            item.sessionId === respFirstSession,
        ),
        false,
      );
      assert.deepEqual([...activeSessions.keys()], ["S_1"]);
      cdp.close();
    },
  );
});

test("connectCdp never forwards timed-out negative-id responses to SDK callbacks", async () => {
  let socketRef;
  let delayedId = null;
  await withFakeWebSocket(
    (socket) => {
      socketRef = socket;
      return {
        onSend(raw) {
          const parsed = JSON.parse(raw);
          if (parsed.method === "Slow.internal") {
            delayedId = parsed.id;
          }
        },
      };
    },
    async () => {
      const sdkMessages = [];
      const sdkResponses = [];
      const cdp = await connectCdp("ws://127.0.0.1:9333/a", {
        onMessage: (text) => sdkMessages.push(JSON.parse(text)),
        onResponse: (msg) => sdkResponses.push(msg),
      });

      await assert.rejects(
        () => cdp.call("Slow.internal", {}, { timeout: 15 }),
        /timed out: Slow\.internal/,
      );
      assert.ok(typeof delayedId === "number" && delayedId < 0);

      socketRef.emitMessage(JSON.stringify({ id: delayedId, result: { late: true } }));
      socketRef.emitMessage(JSON.stringify({ id: -999, error: { code: -32000, message: "late" } }));

      assert.deepEqual(sdkMessages, []);
      assert.deepEqual(sdkResponses, []);
      cdp.close();
    },
  );
});

test("timed-out internal Target.attachToTarget cleans up late session and keeps real SDK S_1 intact", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { pathToFileURL } = await import("node:url");
  const { WindowsBindings } = await import("../src/bindings.mjs");

  let seq = 0;
  const activeSessions = new Map();
  const sdkAttaches = [];
  const detachedSessions = [];
  const sdkEvalSessions = [];
  const leakedToSdk = [];
  const pageTargets = [];
  let targetSeq = 0;
  let delayNextInternalAttachMs = 0;

  class TimedOutAttachMockWebSocket extends EventTarget {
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
      const handle = () => {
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
        this.emit({ id, result: {} });
      };

      if (msg.method === "Target.attachToTarget" && msg.id < 0 && delayNextInternalAttachMs > 0) {
        const wait = delayNextInternalAttachMs;
        delayNextInternalAttachMs = 0;
        setTimeout(handle, wait);
        return;
      }
      queueMicrotask(handle);
    }

    close() {
      if (this.closed) return;
      this.closed = true;
      this.readyState = 3;
      this.dispatchEvent(new Event("close"));
    }
  }

  const dir = await mkdtemp(join(tmpdir(), "ego-win-timeout-attach-"));
  const prevState = process.env.EGO_BROWSER_STATE_DIR;
  const prevWs = globalThis.WebSocket;
  const prevEgo = globalThis.ego;
  const prevHook = globalThis.__runTimedOutAttach;
  process.env.EGO_BROWSER_STATE_DIR = dir;
  globalThis.WebSocket = TimedOutAttachMockWebSocket;

  const sdkUrl = pathToFileURL(join(process.cwd(), "vendor", "sdk", "index.js")).href;
  const sdk = await import(sdkUrl);
  let cdp;
  try {
    const holder = { bindings: null };
    cdp = await connectCdp("ws://127.0.0.1:9349/devtools/browser/timeout", {
      onMessage: (text) => {
        const parsed = JSON.parse(text);
        if (
          (typeof parsed.id === "number" && parsed.id < 0) ||
          parsed.params?.sessionId === "S_2"
        ) {
          leakedToSdk.push(parsed);
        }
        holder.bindings?.onCDPMessage?.(text);
      },
      onSendError: (message, code) => holder.bindings?.onSendCDPMessageError?.(message, code),
      onResponse: (message) => holder.bindings?.observeResponse?.(message),
    });
    const bindings = await WindowsBindings.create({
      cdp,
      endpoint: "ws://127.0.0.1:9349/devtools/browser/timeout",
      cursor: null,
      overlayEnabled: false,
      statePort: 9349,
    });
    holder.bindings = bindings;
    globalThis.ego = bindings;
    globalThis.__runTimedOutAttach = async () => {
      delayNextInternalAttachMs = 60;
      await assert.rejects(
        () =>
          cdp.call(
            "Target.attachToTarget",
            { targetId: "T_1", flatten: true },
            { timeout: 15 },
          ),
        /timed out: Target\.attachToTarget/,
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
    };
    sdk.installEgoSdk(globalThis);

    const code = await sdk.runMain({
      argv: [],
      stdinText: `
        const task = await taskSpace("timeout-attach");
        const page = task.page("p1");
        await page.evaluate("1");
        await globalThis.__runTimedOutAttach();
        await page.evaluate("2");
      `,
    });
    assert.equal(code, 0);
    assert.deepEqual(sdkAttaches, ["S_1"]);
    assert.deepEqual(detachedSessions, ["S_2"]);
    assert.deepEqual([...activeSessions.keys()], ["S_1"]);
    assert.deepEqual(leakedToSdk, []);
    assert.ok(sdkEvalSessions.length >= 2);
    assert.ok(sdkEvalSessions.every((session) => session === "S_1"));
  } finally {
    await sdk.disposeEgoSdk?.(globalThis).catch(() => {});
    cdp?.close();
    if (prevHook === undefined) delete globalThis.__runTimedOutAttach;
    else globalThis.__runTimedOutAttach = prevHook;
    if (prevEgo === undefined) delete globalThis.ego;
    else globalThis.ego = prevEgo;
    globalThis.WebSocket = prevWs;
    if (prevState === undefined) delete process.env.EGO_BROWSER_STATE_DIR;
    else process.env.EGO_BROWSER_STATE_DIR = prevState;
    await rm(dir, { recursive: true, force: true });
  }
});

test("out-of-order SDK attach event before internal attach never blackholes S_SDK", async () => {
  let socketRef;
  let internalAttachId = null;
  let sdkAttachId = null;
  await withFakeWebSocket(
    (socket) => {
      socketRef = socket;
      return {
        onSend(raw) {
          const parsed = JSON.parse(raw);
          if (parsed.method === "Target.attachToTarget") {
            if (parsed.id < 0) internalAttachId = parsed.id;
            else sdkAttachId = parsed.id;
          }
        },
      };
    },
    async () => {
      const sdkMessages = [];
      const cdp = await connectCdp("ws://127.0.0.1:9333/a", {
        onMessage: (text) => sdkMessages.push(JSON.parse(text)),
      });

      const internalPromise = cdp.attach("tab-race");
      cdp.sendRaw(
        JSON.stringify({
          id: 1,
          method: "Target.attachToTarget",
          params: { targetId: "tab-race", flatten: true },
        }),
      );
      assert.ok(internalAttachId < 0);
      assert.equal(sdkAttachId, 1);

      socketRef.emitMessage(
        JSON.stringify({
          method: "Target.attachedToTarget",
          params: {
            sessionId: "S_SDK",
            targetInfo: { targetId: "tab-race", type: "page" },
            waitingForDebugger: false,
          },
        }),
      );
      socketRef.emitMessage(JSON.stringify({ id: sdkAttachId, result: { sessionId: "S_SDK" } }));

      socketRef.emitMessage(
        JSON.stringify({
          method: "Target.attachedToTarget",
          params: {
            sessionId: "S_INT",
            targetInfo: { targetId: "tab-race", type: "page" },
            waitingForDebugger: false,
          },
        }),
      );
      socketRef.emitMessage(
        JSON.stringify({ id: internalAttachId, result: { sessionId: "S_INT" } }),
      );

      assert.equal(await internalPromise, "S_INT");

      socketRef.emitMessage(
        JSON.stringify({ id: 2, sessionId: "S_SDK", result: { value: "sdk-alive" } }),
      );
      socketRef.emitMessage(
        JSON.stringify({ method: "Page.loadEventFired", sessionId: "S_SDK", params: {} }),
      );
      socketRef.emitMessage(
        JSON.stringify({ method: "DOM.documentUpdated", sessionId: "S_INT", params: {} }),
      );
      socketRef.emitMessage(
        JSON.stringify({
          method: "Target.detachedFromTarget",
          params: { sessionId: "S_INT", targetId: "tab-race" },
        }),
      );

      assert.ok(sdkMessages.some((msg) => msg.id === 1 && msg.result?.sessionId === "S_SDK"));
      assert.ok(
        sdkMessages.some(
          (msg) => msg.id === 2 && msg.sessionId === "S_SDK" && msg.result?.value === "sdk-alive",
        ),
      );
      assert.ok(
        sdkMessages.some(
          (msg) => msg.method === "Page.loadEventFired" && msg.sessionId === "S_SDK",
        ),
      );
      assert.equal(
        sdkMessages.some(
          (msg) => msg.sessionId === "S_INT" || msg.params?.sessionId === "S_INT",
        ),
        false,
      );
      cdp.close();
    },
  );
});

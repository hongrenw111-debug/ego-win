// Internal CDP calls use negative ids so they never collide with the
// embedded SDK's positive request sequence.
export async function connectCdp(wsUrl, { onMessage, onSendError, onResponse } = {}) {
  const socket = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    const onOpen = () => {
      socket.removeEventListener("error", onError);
      resolve();
    };
    const onError = (event) => {
      socket.removeEventListener("open", onOpen);
      const detail =
        event?.error?.message ||
        event?.message ||
        `failed to connect to CDP endpoint ${wsUrl}`;
      const error = new Error(detail);
      if (event?.error) error.cause = event.error;
      reject(error);
    };
    socket.addEventListener("open", onOpen, { once: true });
    socket.addEventListener("error", onError, { once: true });
  });

  let nextInternalId = -1;
  const pending = new Map();
  const listeners = new Map();
  const closeListeners = new Set();
  const internalSessions = new Set();
  const sdkSessions = new Set();
  const attachQueues = new Map();
  const internalAttachEntries = new Map();
  const timedOutInternalAttaches = new Map();
  const sdkAttachEntries = new Map();
  let closed = false;

  function enqueueAttach(targetId, entry, front = false) {
    let queue = attachQueues.get(targetId);
    if (!queue) {
      queue = [];
      attachQueues.set(targetId, queue);
    }
    if (front) queue.unshift(entry);
    else queue.push(entry);
  }

  function removeAttachEntry(targetId, entry) {
    const queue = attachQueues.get(targetId);
    if (!queue) return;
    const index = queue.indexOf(entry);
    if (index >= 0) queue.splice(index, 1);
    if (queue.length === 0) attachQueues.delete(targetId);
  }

  function shiftAttachEntry(targetId) {
    const queue = attachQueues.get(targetId);
    if (!queue || queue.length === 0) return null;
    const entry = queue.shift();
    if (queue.length === 0) attachQueues.delete(targetId);
    return entry;
  }

  function requeueMismatchedInternalAttach(sessionId) {
    for (const map of [internalAttachEntries, timedOutInternalAttaches]) {
      for (const record of map.values()) {
        if (record.entry.matchedSessionId === sessionId) {
          record.entry.eventMatched = false;
          record.entry.matchedSessionId = null;
          enqueueAttach(record.targetId, record.entry, true);
          return;
        }
      }
    }
  }

  function shouldSuppressForSdk(message) {
    if (message.sessionId && internalSessions.has(message.sessionId)) {
      return true;
    }
    if (message.method === "Target.attachedToTarget" && !message.sessionId) {
      const sessionId = message.params?.sessionId;
      if (sessionId && sdkSessions.has(sessionId)) return false;
      if (sessionId && internalSessions.has(sessionId)) return true;
      const targetId = message.params?.targetInfo?.targetId;
      if (!targetId) return false;
      const entry = shiftAttachEntry(targetId);
      if (entry) {
        entry.eventMatched = true;
        entry.matchedSessionId = sessionId || null;
      }
      if (entry?.internal) {
        if (sessionId && !sdkSessions.has(sessionId)) internalSessions.add(sessionId);
        return true;
      }
      return false;
    }
    if (message.method === "Target.detachedFromTarget") {
      const sessionId = message.params?.sessionId;
      if (sessionId && internalSessions.has(sessionId)) {
        internalSessions.delete(sessionId);
        return true;
      }
      if (sessionId) sdkSessions.delete(sessionId);
    }
    return false;
  }

  socket.addEventListener("message", (event) => {
    const text = typeof event.data === "string" ? event.data : String(event.data);
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      if (onMessage) {
        try {
          onMessage(text);
        } catch {}
      }
      return;
    }
    if (typeof message.id === "number" && message.id < 0) {
      const timedOutAttach = timedOutInternalAttaches.get(message.id);
      if (timedOutAttach) {
        timedOutInternalAttaches.delete(message.id);
        removeAttachEntry(timedOutAttach.targetId, timedOutAttach.entry);
        const sessionId = !message.error ? message.result?.sessionId : null;
        if (
          typeof sessionId === "string" &&
          sessionId.length > 0 &&
          !sdkSessions.has(sessionId)
        ) {
          internalSessions.add(sessionId);
          void call("Target.detachFromTarget", { sessionId }).catch(() => {});
        }
        return;
      }
      const attachRecord = internalAttachEntries.get(message.id);
      if (attachRecord) {
        internalAttachEntries.delete(message.id);
        removeAttachEntry(attachRecord.targetId, attachRecord.entry);
        const sessionId = !message.error ? message.result?.sessionId : null;
        if (
          typeof sessionId === "string" &&
          sessionId.length > 0 &&
          !sdkSessions.has(sessionId)
        ) {
          internalSessions.add(sessionId);
        }
      }
      const entry = pending.get(message.id);
      if (entry) {
        pending.delete(message.id);
        clearTimeout(entry.timer);
        if (message.error) {
          const error = new Error(message.error.message || "CDP error");
          error.code = message.error.code;
          error.data = message.error.data;
          entry.reject(error);
        } else {
          entry.resolve(message.result || {});
        }
      }
      return;
    }
    if (message.id !== undefined && sdkAttachEntries.has(message.id)) {
      const attachRecord = sdkAttachEntries.get(message.id);
      sdkAttachEntries.delete(message.id);
      removeAttachEntry(attachRecord.targetId, attachRecord.entry);
      const sessionId = !message.error ? message.result?.sessionId : null;
      if (typeof sessionId === "string" && sessionId.length > 0) {
        sdkSessions.add(sessionId);
        if (internalSessions.delete(sessionId)) {
          requeueMismatchedInternalAttach(sessionId);
        }
      }
    }
    if (!shouldSuppressForSdk(message)) {
      if (onMessage) {
        try {
          onMessage(text);
        } catch {}
      }
      if (onResponse) {
        try {
          onResponse(message);
        } catch {}
      }
    }
    if (message.method) {
      for (const handler of listeners.get(message.method) || []) {
        try {
          handler(message.params || {}, message.sessionId);
        } catch {}
      }
    }
  });

  socket.addEventListener("close", () => {
    closed = true;
    internalSessions.clear();
    sdkSessions.clear();
    attachQueues.clear();
    internalAttachEntries.clear();
    timedOutInternalAttaches.clear();
    sdkAttachEntries.clear();
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(new Error("CDP socket closed"));
    }
    pending.clear();
    for (const handler of closeListeners) {
      try {
        handler();
      } catch {}
    }
    closeListeners.clear();
  });

  function call(method, params = {}, options = {}) {
    if (closed) return Promise.reject(new Error("CDP socket is closed"));
    const id = nextInternalId--;
    const payload = { id, method, params };
    if (options.sessionId) payload.sessionId = options.sessionId;
    const timeoutMs = options.timeout ?? 30000;
    const isInternalAttach =
      method === "Target.attachToTarget" &&
      !options.sessionId &&
      typeof params?.targetId === "string";
    return new Promise((resolve, reject) => {
      let attachRecord = null;
      if (isInternalAttach) {
        const entry = { internal: true, eventMatched: false, matchedSessionId: null };
        attachRecord = { targetId: params.targetId, entry };
        enqueueAttach(params.targetId, entry);
        internalAttachEntries.set(id, attachRecord);
      }
      const cleanupUnsentAttach = () => {
        if (!attachRecord) return;
        internalAttachEntries.delete(id);
        removeAttachEntry(attachRecord.targetId, attachRecord.entry);
      };
      const timer = setTimeout(() => {
        pending.delete(id);
        if (attachRecord) {
          internalAttachEntries.delete(id);
          timedOutInternalAttaches.set(id, attachRecord);
        }
        reject(new Error(`CDP request timed out: ${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        socket.send(JSON.stringify(payload));
      } catch (error) {
        pending.delete(id);
        clearTimeout(timer);
        cleanupUnsentAttach();
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  function sendRaw(text) {
    if (closed || socket.readyState !== 1) {
      if (onSendError) {
        onSendError("CDP channel unavailable", "EGO_CDP_CHANNEL_UNAVAILABLE");
      }
      return;
    }
    let sdkAttachRecord = null;
    if (typeof text === "string" && text.includes("Target.attachToTarget")) {
      try {
        const parsed = JSON.parse(text);
        if (
          parsed?.method === "Target.attachToTarget" &&
          !parsed.sessionId &&
          typeof parsed.params?.targetId === "string" &&
          parsed.id !== undefined
        ) {
          const entry = { internal: false, eventMatched: false, matchedSessionId: null };
          sdkAttachRecord = { id: parsed.id, targetId: parsed.params.targetId, entry };
          enqueueAttach(parsed.params.targetId, entry);
          sdkAttachEntries.set(parsed.id, sdkAttachRecord);
        }
      } catch {}
    }
    try {
      socket.send(text);
    } catch (error) {
      if (sdkAttachRecord) {
        sdkAttachEntries.delete(sdkAttachRecord.id);
        removeAttachEntry(sdkAttachRecord.targetId, sdkAttachRecord.entry);
      }
      if (onSendError) {
        const message = error instanceof Error ? error.message : String(error);
        onSendError(message, "EGO_CDP_SEND_FAILED");
      }
    }
  }

  function on(method, handler) {
    if (!listeners.has(method)) listeners.set(method, []);
    listeners.get(method).push(handler);
    return () => {
      const list = listeners.get(method) || [];
      const index = list.indexOf(handler);
      if (index >= 0) list.splice(index, 1);
    };
  }

  function onClose(handler) {
    if (closed) {
      try {
        handler();
      } catch {}
      return () => {};
    }
    closeListeners.add(handler);
    return () => {
      closeListeners.delete(handler);
    };
  }

  async function attach(targetId) {
    const { sessionId } = await call("Target.attachToTarget", {
      targetId,
      flatten: true,
    });
    return sessionId;
  }

  return {
    call,
    sendRaw,
    on,
    onClose,
    attach,
    close: () => {
      try {
        socket.close();
      } catch {}
    },
    get closed() {
      return closed;
    },
  };
}

import { buildSnapshotTree, visibleBackendNodeIdsInViewport } from "./snapshot.mjs";
import { flattenDomTree, indexAxNodes } from "./page-tree.mjs";
import { TaskSpaceRegistry } from "./task-space-registry.mjs";

const INVALID = "EGO_INVALID_ARGUMENT";

function invalidArgument(message) {
  const error = new TypeError(message);
  error.error_code = INVALID;
  return error;
}

function egoError(message, code) {
  return { error: message, error_code: code };
}

function rejectWith(message, code) {
  const error = new Error(message);
  error.error_code = code;
  return error;
}

function requireString(value, label) {
  if (typeof value !== "string" || value.length === 0) {
    throw invalidArgument(`${label} must be a non-empty string`);
  }
}

function requireInteger(value, label) {
  if (!Number.isInteger(value)) {
    throw invalidArgument(`${label} must be an integer`);
  }
}

const SUPPORTED_PROFILES = Object.freeze([
  Object.freeze({ id: "Default", name: "Default", isDefault: true }),
]);

function isKnownProfile(profileId) {
  const normalized = profileId.trim().toLowerCase();
  if (normalized === "" || normalized === "default") return true;
  return SUPPORTED_PROFILES.some((profile) => profile.id === profileId);
}

export class WindowsBindings {
  #cdp;
  #registry;
  #selected = null;
  #cursor;
  #overlayEnabled;
  #activeTargetIds = new Map();
  #pendingTabCreates = new Map();
  #attributedTabs = new Map();
  #pendingWrites = new Set();
  #sweepUnclaimed = false;

  constructor({ cdp, registry, cursor, overlayEnabled = true, sweepUnclaimed = false }) {
    this.#sweepUnclaimed = sweepUnclaimed;
    this.#cdp = cdp;
    this.#registry = registry;
    this.#cursor = cursor;
    this.#overlayEnabled = overlayEnabled;

    this.isUserBrowser = false;
    this.onCDPMessage = null;
    this.onSendCDPMessageError = null;
  }

  static async create({
    cdp,
    endpoint,
    cursor,
    overlayEnabled,
    sweepUnclaimed = false,
    statePort,
  }) {
    const registry = new TaskSpaceRegistry(cdp, endpoint, { port: statePort });
    await registry.all().catch(() => {});
    const bindings = new WindowsBindings({
      cdp,
      registry,
      cursor,
      overlayEnabled,
      sweepUnclaimed,
    });
    cdp.on("Target.targetCreated", (params) => {
      bindings.#trackWrite(bindings.#onTargetCreated(params));
    });
    cdp.on("Target.targetDestroyed", (params) => {
      bindings.#onTargetDestroyed(params);
    });
    cdp.onClose?.(() => {
      bindings.#settlePendingTabCreates();
    });
    return bindings;
  }

  static #controlBlock(space) {
    if (space.ownership === "user") {
      return egoError("user-owned", "EGO_TASK_SPACE_USER_IN_CONTROL");
    }
    if (space.controlHeldBy === "user") {
      return egoError("manual_takeover", "EGO_TASK_SPACE_USER_IN_CONTROL");
    }
    return null;
  }

  async #selectedSpace() {
    if (this.#selected === null) {
      return { error: egoError("Task space not selected", "EGO_TASK_SPACE_NOT_SELECTED") };
    }
    const space = await this.#registry.get(this.#selected);
    if (!space) {
      return {
        error: egoError(`Task space not found: ${this.#selected}`, "EGO_TASK_SPACE_NOT_FOUND"),
      };
    }
    const blocked = WindowsBindings.#controlBlock(space);
    if (blocked) return { error: blocked };
    return { space };
  }

  async #requireAgentSpace(operation) {
    const resolved = await this.#selectedSpace();
    if (resolved.error) return resolved.error;
    return operation(resolved.space);
  }

  #ownedTabIds(space) {
    const ids = new Set(space.tabTargetIds || []);
    for (const targetId of this.#attributedTabs.get(space.id) || []) {
      ids.add(targetId);
    }
    return ids;
  }

  async #tabsOf(space) {
    const { targetInfos = [] } = await this.#cdp.call("Target.getTargets");
    const pages = targetInfos.filter((target) => target.type === "page");
    const scoped = await this.#tabsOwnedBy(space, pages);
    const activeId = this.#activeTargetIds.get(space.id) ?? null;
    const hasActive = activeId !== null && scoped.some((target) => target.targetId === activeId);
    return scoped.map((target, index) => ({
      index,
      targetId: target.targetId,
      url: target.url || "",
      title: target.title || "",
      active: hasActive ? target.targetId === activeId : index === scoped.length - 1,
    }));
  }

  async #activePage(space) {
    const tabs = await this.#tabsOf(space);
    if (tabs.length === 0) return null;
    return tabs.find((tab) => tab.active) || tabs[tabs.length - 1];
  }

  async #detachSession(sessionId) {
    if (!sessionId) return;
    await this.#cdp.call("Target.detachFromTarget", { sessionId }).catch(() => {});
  }

  sendCDPMessage(payload) {
    if (this.#selected === null) {
      this.onSendCDPMessageError?.("Task space not selected", "EGO_TASK_SPACE_NOT_SELECTED");
      return;
    }
    const space = this.#registry.peek(this.#selected);
    if (!space) {
      this.onSendCDPMessageError?.(
        `Task space not found: ${this.#selected}`,
        "EGO_TASK_SPACE_NOT_FOUND",
      );
      return;
    }
    const blocked = WindowsBindings.#controlBlock(space);
    if (blocked) {
      this.onSendCDPMessageError?.(blocked.error, blocked.error_code);
      return;
    }
    this.#observeActivation(payload, space.id);
    const rawCreateId = this.#observeTabRequest(payload);
    this.#cdp.sendRaw(payload);
    if (rawCreateId !== null && this.#cdp.closed) {
      this.#settlePendingTabCreate(rawCreateId);
    }
  }

  #trackWrite(promise) {
    const tracked = Promise.resolve(promise)
      .catch(() => {})
      .finally(() => {
        this.#pendingWrites.delete(tracked);
      });
    this.#pendingWrites.add(tracked);
    return tracked;
  }

  #observeTabRequest(payload) {
    let message;
    try {
      message = JSON.parse(String(payload));
    } catch {
      return null;
    }
    if (message?.method !== "Target.createTarget") return null;
    if (typeof message.id !== "number") return null;
    this.#settlePendingTabCreate(message.id);
    let resolve;
    const pending = new Promise((done) => {
      resolve = done;
    });
    this.#pendingTabCreates.set(message.id, {
      spaceId: this.#selected,
      background: message.params?.background === true,
      resolve,
    });
    this.#trackWrite(pending);
    return message.id;
  }

  #settlePendingTabCreate(id) {
    if (id === null || id === undefined) return;
    const entry = this.#pendingTabCreates.get(id);
    if (!entry) return;
    this.#pendingTabCreates.delete(id);
    entry.resolve();
  }

  #settlePendingTabCreates() {
    for (const entry of this.#pendingTabCreates.values()) {
      entry.resolve();
    }
    this.#pendingTabCreates.clear();
  }

  async #drainPendingWrites() {
    if (this.#cdp.closed) this.#settlePendingTabCreates();
    while (this.#pendingWrites.size > 0) {
      await Promise.all([...this.#pendingWrites]);
    }
  }

  async closeOwnedTabs({ includeUnattributed = false } = {}) {
    await this.#drainPendingWrites();
    const spaces = await this.#registry.all().catch(() => []);
    const activeSpaceIds = new Set(spaces.map((space) => space.id));
    const claimed = new Set();
    for (const space of spaces) {
      for (const targetId of space.tabTargetIds || []) claimed.add(targetId);
    }
    for (const [spaceId, remembered] of this.#attributedTabs) {
      if (activeSpaceIds.has(spaceId)) {
        for (const targetId of remembered) claimed.add(targetId);
      }
    }
    const targets = new Set();
    for (const remembered of this.#attributedTabs.values()) {
      for (const targetId of remembered) {
        if (!claimed.has(targetId)) targets.add(targetId);
      }
    }
    for (const spaceId of [...this.#activeTargetIds.keys()]) {
      if (!activeSpaceIds.has(spaceId)) this.#activeTargetIds.delete(spaceId);
    }
    if (includeUnattributed) {
      const unattributed = await this.#withRegistryLock(() => this.#unattributedPages());
      for (const targetId of unattributed) targets.add(targetId);
    }
    for (const targetId of targets) {
      await this.#cursor?.invalidate?.(targetId);
      await this.#cdp.call("Target.closeTarget", { targetId }).catch(() => {});
      this.#clearActiveTarget(targetId);
    }
    return targets.size;
  }

  async #withRegistryLock(fn) {
    if (typeof this.#registry.withLock === "function") {
      return this.#registry.withLock(fn);
    }
    return fn();
  }

  async #unattributedPages() {
    const { targetInfos = [] } = await this.#cdp
      .call("Target.getTargets")
      .catch(() => ({ targetInfos: [] }));
    const claimed = new Set();
    for (const space of await this.#registry.all().catch(() => [])) {
      for (const targetId of space.tabTargetIds || []) claimed.add(targetId);
    }
    for (const remembered of this.#attributedTabs.values()) {
      for (const targetId of remembered) claimed.add(targetId);
    }
    return targetInfos
      .filter((target) => target.type === "page" && !claimed.has(target.targetId))
      .map((target) => target.targetId);
  }

  observeResponse(message) {
    if (message?.id === undefined) return;
    const entry = this.#pendingTabCreates.get(message.id);
    if (entry === undefined) return;
    this.#pendingTabCreates.delete(message.id);
    const targetId = message?.result?.targetId;
    if (typeof targetId === "string") {
      this.#assignTab(entry.spaceId, targetId);
      if (
        !entry.background &&
        entry.spaceId !== null &&
        entry.spaceId !== undefined &&
        !this.#activeTargetIds.has(entry.spaceId)
      ) {
        this.#activeTargetIds.set(entry.spaceId, targetId);
      }
    }
    entry.resolve();
  }

  #assignTab(spaceId, targetId) {
    if (spaceId === null || typeof targetId !== "string") return null;
    let remembered = this.#attributedTabs.get(spaceId);
    if (!remembered) {
      remembered = new Set();
      this.#attributedTabs.set(spaceId, remembered);
    }
    remembered.add(targetId);
    return this.#trackWrite(Promise.resolve().then(() => this.#registry.addTab(spaceId, targetId)));
  }

  #findAttributedOwner(targetId) {
    for (const [spaceId, tabs] of this.#attributedTabs) {
      if (tabs.has(targetId)) return spaceId;
    }
    for (const space of this.#registry.peekAll?.() || []) {
      if ((space.tabTargetIds || []).includes(targetId)) return space.id;
    }
    return null;
  }

  async #findOwnerSpaceId(openerId) {
    const spaces = await this.#registry.all().catch(() => []);
    const byTab = new Map();
    for (const space of spaces) {
      for (const targetId of space.tabTargetIds || []) {
        byTab.set(targetId, space.id);
      }
    }
    let current = openerId;
    for (let depth = 0; depth <= 6 && current; depth += 1) {
      const owner = this.#findAttributedOwner(current) ?? byTab.get(current) ?? null;
      if (owner !== null) return owner;
      let info;
      try {
        info = await this.#cdp.call("Target.getTargetInfo", { targetId: current });
      } catch {
        return null;
      }
      current = info?.targetInfo?.openerId || null;
    }
    return null;
  }

  async #onTargetCreated(params) {
    const info = params?.targetInfo;
    if (!info || info.type !== "page" || !info.openerId) return;
    const directOwner = this.#findAttributedOwner(info.openerId);
    if (directOwner !== null) {
      await this.#assignTab(directOwner, info.targetId);
      return;
    }
    const ownerSpaceId = await this.#findOwnerSpaceId(info.openerId);
    if (process.env.EGO_WIN_DEBUG) {
      process.stderr.write(
        `[ego-win] targetCreated type=${info.type} opener=${info.openerId.slice(0, 6)} owner=${ownerSpaceId ?? "none"} url=${(info.url || "").slice(0, 40)}\n`,
      );
    }
    if (ownerSpaceId !== null) {
      await this.#assignTab(ownerSpaceId, info.targetId);
    }
  }

  async #tabsOwnedBy(space, pages) {
    if (!space) return [];
    const live = new Set(pages.map((target) => target.targetId));
    const owned = new Set([...this.#ownedTabIds(space)].filter((id) => live.has(id)));
    if (owned.size === 0) return [];
    return pages.filter((target) => owned.has(target.targetId));
  }

  #clearActiveTarget(targetId) {
    if (typeof targetId !== "string") return;
    for (const [spaceId, activeId] of this.#activeTargetIds) {
      if (activeId === targetId) this.#activeTargetIds.delete(spaceId);
    }
  }

  #onTargetDestroyed(params) {
    this.#clearActiveTarget(params?.targetId);
    if (typeof params?.targetId === "string") {
      void this.#cursor?.invalidate?.(params.targetId);
    }
  }

  #observeActivation(payload, spaceId) {
    let message;
    try {
      message = JSON.parse(String(payload));
    } catch {
      return;
    }
    const method = message?.method;
    const params = message?.params || {};
    if (method === "Target.activateTarget" && typeof params.targetId === "string") {
      if (process.env.EGO_WIN_DEBUG) {
        process.stderr.write(`[ego-win] activate ${params.targetId}\n`);
      }
      const ownerSpaceId = this.#findAttributedOwner(params.targetId) ?? spaceId;
      if (ownerSpaceId !== null && ownerSpaceId !== undefined) {
        this.#activeTargetIds.set(ownerSpaceId, params.targetId);
      }
      return;
    }
    if (method === "Target.closeTarget" && typeof params.targetId === "string") {
      this.#clearActiveTarget(params.targetId);
      return;
    }
    if (method === "Target.createTarget" && params.background !== true) {
      if (process.env.EGO_WIN_DEBUG) {
        process.stderr.write(`[ego-win] createTarget ${params.url}\n`);
      }
      if (spaceId !== null && spaceId !== undefined) {
        this.#activeTargetIds.delete(spaceId);
      }
    }
  }

  async getBrowserVersion() {
    try {
      const version = await this.#cdp.call("Browser.getVersion");
      return {
        currentVersion: version.product || "Chromium",
        updateAvailable: false,
        winPort: true,
      };
    } catch (error) {
      return egoError(error.message, "EGO_BROWSER_UNAVAILABLE");
    }
  }

  async listProfiles() {
    // Chrome profiles cannot be switched over CDP for a running instance.
    return { profiles: [...SUPPORTED_PROFILES] };
  }

  async listTaskSpaces() {
    return {
      taskSpaces: (await this.#registry.all()).map((space) => ({
        id: space.id,
        taskId: space.name,
        name: space.name,
        createdBy: space.createdBy,
        ownership: space.ownership,
        recentTabTitles: space.recentTabTitles || [],
      })),
    };
  }

  async #dropUnclaimedPages() {
    for (const targetId of await this.#unattributedPages()) {
      await this.#cdp.call("Target.closeTarget", { targetId }).catch(() => {});
      this.#clearActiveTarget(targetId);
    }
  }

  async createTaskSpace(name, profileId) {
    requireString(name, "name");
    if (profileId !== undefined && typeof profileId !== "string") {
      throw invalidArgument("profileId must be a string");
    }
    if (profileId && !isKnownProfile(profileId)) {
      return egoError("Profile not found", "EGO_PROFILE_NOT_FOUND");
    }
    const op = (async () => {
      const result = await this.#withRegistryLock(async () => {
        const existing = await this.#registry.findByName(name);
        if (existing) {
          return existing.ownership === "user"
            ? { error: egoError("Task space name in use", "EGO_TASK_SPACE_NAME_IN_USE") }
            : { space: existing, created: false };
        }

        const { targetId } = await this.#cdp.call("Target.createTarget", {
          url: "about:blank",
        });
        const space = await this.#registry.add({ name, tabTargetId: targetId });
        this.#attributedTabs.set(space.id, new Set([targetId]));
        this.#selected = space.id;
        this.#activeTargetIds.set(space.id, targetId);
        if (this.#sweepUnclaimed) await this.#dropUnclaimedPages();
        return { space, targetId, created: true };
      });
      if (result.error) return result.error;
      if (result.created && this.#overlayEnabled) {
        await this.#cursor?.watch(result.targetId);
      }
      return { id: result.space.id, taskId: result.space.name, name: result.space.name };
    })();
    this.#trackWrite(op);
    return op;
  }

  async claimTaskSpace(id, name) {
    requireInteger(id, "id");
    if (name !== undefined && typeof name !== "string") {
      throw invalidArgument("name must be a string");
    }
    const space = await this.#registry.get(id);
    if (!space) return egoError(`Task space not found: ${id}`, "EGO_TASK_SPACE_NOT_FOUND");
    const patch = { ownership: "agent", controlHeldBy: "agent", handoffReason: null };
    if (name) {
      patch.name = name;
      patch.taskId = name;
    }
    await this.#registry.update(id, patch);
    return { id, taskId: patch.name || space.name, name: patch.name || space.name };
  }

  useTaskSpace(id) {
    requireInteger(id, "id");
    this.#selected = id;
    if (this.#registry.peek(id) === null) {
      return this.#registry
        .get(id)
        .catch(() => null)
        .then(() => id);
    }
    return id;
  }

  async closeTaskSpace() {
    if (this.#selected === null) {
      return egoError("Task space not selected", "EGO_TASK_SPACE_NOT_SELECTED");
    }
    const spaceId = this.#selected;
    await this.#drainPendingWrites();
    const space = await this.#registry.get(spaceId);
    if (!space) {
      return egoError(`Task space not found: ${spaceId}`, "EGO_TASK_SPACE_NOT_FOUND");
    }
    for (const targetId of this.#ownedTabIds(space)) {
      await this.#cursor?.invalidate?.(targetId);
      await this.#cdp.call("Target.closeTarget", { targetId }).catch(() => {});
    }
    this.#attributedTabs.delete(space.id);
    this.#activeTargetIds.delete(space.id);
    await this.#registry.remove(space.id);
    this.#selected = null;
    return `${space.id} task space closed.`;
  }

  async completeTaskSpace() {
    if (this.#selected === null) {
      return egoError("Task space not selected", "EGO_TASK_SPACE_NOT_SELECTED");
    }
    const space = await this.#registry.get(this.#selected);
    if (!space) {
      return egoError(`Task space not found: ${this.#selected}`, "EGO_TASK_SPACE_NOT_FOUND");
    }
    await this.#registry.update(space.id, { ownership: "user", controlHeldBy: "user" });
    return `${space.id} task space completed.`;
  }

  async handOffTaskSpace() {
    if (this.#selected === null) {
      return egoError("Task space not selected", "EGO_TASK_SPACE_NOT_SELECTED");
    }
    const space = await this.#registry.get(this.#selected);
    if (!space) {
      return egoError(`Task space not found: ${this.#selected}`, "EGO_TASK_SPACE_NOT_FOUND");
    }
    // Upstream SDK keys takeover boundary capture on `agentDelegatedToUser`.
    await this.#registry.update(space.id, {
      ownership: "agentDelegatedToUser",
      controlHeldBy: "user",
    });
    return `${space.id} has been handed off to the user.`;
  }

  async takeOverTaskSpace() {
    if (this.#selected === null) {
      return egoError("Task space not selected", "EGO_TASK_SPACE_NOT_SELECTED");
    }
    const space = await this.#registry.get(this.#selected);
    if (!space) {
      return egoError(`Task space not found: ${this.#selected}`, "EGO_TASK_SPACE_NOT_FOUND");
    }
    await this.#registry.update(space.id, {
      ownership: "agent",
      controlHeldBy: "agent",
      handoffReason: null,
    });
    return `${space.id} has been taken over by the agent.`;
  }

  async setAgentTaskState(state) {
    requireString(state, "state");
    return this.#requireAgentSpace(async (space) => {
      if (this.#cursor) {
        const page = await this.#activePage(space);
        if (page) await this.#cursor.setState(page.targetId, state);
      }
      return `${space.id} state updated.`;
    });
  }

  async animationHighlightMouseToPosition(x, y) {
    if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) {
      throw invalidArgument("x and y must be finite numbers");
    }
    return this.#requireAgentSpace(async (space) => {
      if (this.#cursor) {
        const page = await this.#activePage(space);
        if (page) await this.#cursor.highlight(page.targetId, x, y);
      }
      return `${space.id} mouse highlight shown.`;
    });
  }

  async listTabs() {
    return this.#requireAgentSpace(async (space) => {
      const tabs = await this.#tabsOf(space);
      return { tabs };
    });
  }

  async createTab(url) {
    requireString(url, "url");
    const op = this.#requireAgentSpace(async (space) => {
      const targetId = await this.#withRegistryLock(async () => {
        const { targetId: createdId } = await this.#cdp.call("Target.createTarget", { url });
        const persisted = this.#assignTab(space.id, createdId);
        this.#activeTargetIds.set(space.id, createdId);
        await persisted;
        return createdId;
      });
      if (this.#overlayEnabled) await this.#cursor?.watch(targetId);
      return { targetId, url, active: true };
    });
    this.#trackWrite(op);
    return op;
  }

  async snapshot(options = {}) {
    if (this.#selected === null) {
      throw rejectWith("Task space not selected", "EGO_TASK_SPACE_NOT_SELECTED");
    }
    const space = await this.#registry.get(this.#selected);
    if (!space) {
      throw rejectWith(`Task space not found: ${this.#selected}`, "EGO_TASK_SPACE_NOT_FOUND");
    }
    const blocked = WindowsBindings.#controlBlock(space);
    if (blocked) {
      throw rejectWith(blocked.error, blocked.error_code);
    }
    const page = await this.#activePage(space);
    if (!page) {
      throw rejectWith("No page in the current task space", "EGO_WEB_CONTENTS_UNAVAILABLE");
    }
    if (process.env.EGO_WIN_DEBUG) {
      const siblings = await this.#tabsOf(space);
      process.stderr.write(
        `[ego-win] snapshot space=${space.id} target=${page.targetId} url=${page.url} scope=${options.scope || "viewport"}\n` +
          `[ego-win] scopedTabs=${JSON.stringify(siblings.map((tab) => `${tab.targetId.slice(0, 6)}${tab.active ? "*" : ""} ${tab.url}`))}\n`,
      );
    }
    const sessionId = await this.#cdp.attach(page.targetId);
    try {
      await this.#cdp.call("Page.enable", {}, { sessionId }).catch(() => {});
      await this.#cdp.call("DOM.enable", {}, { sessionId }).catch(() => {});
      await this.#cdp.call("Accessibility.enable", {}, { sessionId }).catch(() => {});

      const { nodes = [] } = await this.#cdp.call(
        "Accessibility.getFullAXTree",
        { depth: -1 },
        { sessionId },
      );

      const scope = options.scope || "only_within_viewport";
      let visible = null;
      let rootBackendNodeId = null;

      if (scope === "subtree" && Number.isInteger(options.root)) {
        rootBackendNodeId = options.root;
      } else if (scope === "only_within_viewport") {
        visible = await this.#viewportBackendNodeIds(sessionId);
      }

      const dom = await this.#cdp
        .call("DOM.getDocument", { depth: -1, pierce: true }, { sessionId })
        .catch(() => null);
      const frameIndexes = await this.#frameIndexes(sessionId);
      const pageNodes = dom
        ? flattenDomTree({
            domRoot: dom.root,
            axIndex: indexAxNodes(nodes),
            frameIndexes,
          })
        : nodes;

      if (process.env.EGO_WIN_DEBUG) {
        process.stderr.write(
          `[ego-win] frames=${frameIndexes.size} sizes=${JSON.stringify(
            [...frameIndexes.values()].map((index) => index.size),
          )}\n`,
        );
      }

      const tree = buildSnapshotTree(pageNodes, {
        interactiveOnly: Boolean(options.interactiveOnly),
        rootBackendNodeId,
        visibleBackendNodeIds: visible,
        includeActionMarks: options.includeActionMarks !== false,
        includeStableLocator: options.includeStableLocator !== false,
      });

      if (process.env.EGO_WIN_DEBUG) {
        process.stderr.write(
          `[ego-win] axNodes=${nodes.length} dom=${dom ? "yes" : "no"} flattened=${pageNodes.length} viewportVisible=${visible ? visible.size : "all"} refs=${tree.refs.length}\n` +
            `[ego-win] shape=${JSON.stringify(pageNodes.map((n) => `${n.parentId ?? "-"}>${n.nodeId}:${n.role?.value}#${n.backendDOMNodeId ?? "-"}`))}\n`,
        );
      }

      let content = tree.content;
      if (typeof options.maxResultLength === "number" && options.maxResultLength > 0) {
        if (content.length > options.maxResultLength) {
          content = `${content.slice(0, options.maxResultLength)}\n... [truncated]`;
        }
      }
      return { content, refs: tree.refs };
    } finally {
      await this.#detachSession(sessionId);
    }
  }

  async #viewportBackendNodeIds(sessionId) {
    try {
      const metrics = await this.#cdp.call("Page.getLayoutMetrics", {}, { sessionId });
      const viewport = metrics.cssVisualViewport || metrics.visualViewport;
      if (!viewport) return null;
      const screenshot = await this.#cdp.call(
        "DOMSnapshot.captureSnapshot",
        {
          computedStyles: [],
          includeDOMRects: true,
          includePaintOrder: false,
        },
        { sessionId },
      );
      return visibleBackendNodeIdsInViewport(screenshot, [
        viewport.pageX || 0,
        viewport.pageY || 0,
        viewport.clientWidth,
        viewport.clientHeight,
      ]);
    } catch {
      return null;
    }
  }

  // Chrome computes frame AX trees lazily and omits OOPIF frames from the
  // page's own frame and AX trees.
  async #frameIndexes(sessionId) {
    const indexes = new Map();
    const attached = [];
    try {
      const outOfProcess = await this.#iframeTargetSessions(attached);
      const visitedSessions = new Set();
      const visit = async (session) => {
        if (visitedSessions.has(session)) return;
        visitedSessions.add(session);
        let tree;
        try {
          tree = await this.#cdp.call("Page.getFrameTree", {}, { sessionId: session });
        } catch {
          return;
        }
        const children = [];
        const collect = (node) => {
          for (const child of node.childFrames || []) {
            if (child?.frame?.id) children.push(child.frame);
            collect(child);
          }
        };
        collect(tree.frameTree);

        for (const frame of children) {
          let owner;
          try {
            owner = await this.#cdp.call(
              "DOM.getFrameOwner",
              { frameId: frame.id },
              { sessionId: session },
            );
          } catch {
            continue;
          }
          if (!Number.isInteger(owner.backendNodeId)) continue;

          const inProcess = await this.#frameAxNodes(session, frame.id);
          if (inProcess) {
            indexes.set(owner.backendNodeId, { frameId: frame.id, nodes: inProcess });
            continue;
          }

          const childSession = outOfProcess.get(frame.id);
          if (!childSession) continue;
          const [document, ax] = await Promise.all([
            this.#cdp
              .call("DOM.getDocument", { depth: -1, pierce: true }, { sessionId: childSession })
              .catch(() => null),
            this.#cdp
              .call("Accessibility.getFullAXTree", { depth: -1 }, { sessionId: childSession })
              .catch(() => ({ nodes: [] })),
          ]);
          const nodes = indexAxNodes(ax.nodes || []);
          if (nodes.size === 0 || !document) continue;
          indexes.set(owner.backendNodeId, {
            frameId: frame.id,
            nodes,
            domRoot: document.root,
          });
          await visit(childSession);
        }
      };
      await visit(sessionId);

      for (const [frameId, childSession] of outOfProcess) {
        let owner;
        try {
          owner = await this.#cdp.call("DOM.getFrameOwner", { frameId }, { sessionId });
        } catch {
          continue;
        }
        if (!Number.isInteger(owner.backendNodeId)) continue;
        if (indexes.has(owner.backendNodeId)) continue;
        const [document, ax] = await Promise.all([
          this.#cdp
            .call("DOM.getDocument", { depth: -1, pierce: true }, { sessionId: childSession })
            .catch(() => null),
          this.#cdp
            .call("Accessibility.getFullAXTree", { depth: -1 }, { sessionId: childSession })
            .catch(() => ({ nodes: [] })),
        ]);
        const nodes = indexAxNodes(ax.nodes || []);
        if (nodes.size === 0 || !document) continue;
        indexes.set(owner.backendNodeId, { frameId, nodes, domRoot: document.root });
      }
      return indexes;
    } finally {
      for (const childSession of attached) {
        await this.#detachSession(childSession);
      }
    }
  }

  async #iframeTargetSessions(attached) {
    const sessions = new Map();
    let targets;
    try {
      targets = await this.#cdp.call("Target.getTargets");
    } catch {
      return sessions;
    }
    for (const target of targets.targetInfos || []) {
      if (target.type !== "iframe") continue;
      try {
        const session = await this.#cdp.attach(target.targetId);
        attached.push(session);
        const tree = await this.#cdp.call("Page.getFrameTree", {}, { sessionId: session });
        if (tree?.frameTree?.frame?.id) {
          sessions.set(tree.frameTree.frame.id, session);
        }
      } catch {}
    }
    return sessions;
  }

  async #frameAxNodes(sessionId, frameId) {
    try {
      const { nodes = [] } = await this.#cdp.call(
        "Accessibility.getFullAXTree",
        { depth: -1, frameId },
        { sessionId },
      );
      const index = indexAxNodes(nodes);
      return index.size > 0 ? index : null;
    } catch {
      return null;
    }
  }
}

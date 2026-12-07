import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, readFileSync } from "node:fs";
import { acquireFileLock, atomicWriteFile, readFileAtomic } from "./file-lock.mjs";
import { taskSpaceFile } from "./paths.mjs";

const AGENT = "agent";
const RETRYABLE_SYNC_READ_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

export class TaskSpaceRegistry {
  #cdp;
  #endpoint;
  #port;
  #doc = null;
  #loadedFile = null;
  #loading = null;
  #loadingFile = null;
  #lockContext = new AsyncLocalStorage();

  constructor(cdp, endpoint, { port } = {}) {
    this.#cdp = cdp;
    this.#endpoint = endpoint;
    this.#port = port;
  }

  #file() {
    return taskSpaceFile(this.#port);
  }

  #emptyDocument() {
    return { endpoint: this.#endpoint, nextId: 1, spaces: [] };
  }

  #parseDocument(text) {
    let doc;
    try {
      doc = JSON.parse(text);
    } catch {
      return this.#emptyDocument();
    }
    if (!doc || !Array.isArray(doc.spaces)) return this.#emptyDocument();

    const sameBrowser = doc.endpoint === this.#endpoint;
    const spaces = doc.spaces
      .filter((space) => Number.isInteger(space?.id))
      .map((space) =>
        sameBrowser
          ? space
          : { ...space, tabTargetId: undefined, tabTargetIds: [], stale: true },
      );
    return {
      endpoint: this.#endpoint,
      // Upstream SDK keys its per-space page ledger by numeric space id.
      nextId: Math.max(Number(doc.nextId) || 1, ...spaces.map((space) => space.id + 1), 1),
      spaces,
    };
  }

  async #readDocument(file = this.#file()) {
    try {
      return this.#parseDocument(await readFileAtomic(file, "utf8"));
    } catch {
      return this.#emptyDocument();
    }
  }

  #readDocumentSync() {
    const file = this.#file();
    const lockPath = `${file}.lock`;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        const doc = this.#parseDocument(readFileSync(file, "utf8"));
        this.#doc = doc;
        return doc;
      } catch (error) {
        if (error?.code === "ENOENT") {
          if (existsSync(lockPath)) continue;
          const empty = this.#emptyDocument();
          this.#doc = empty;
          return empty;
        }
        if (RETRYABLE_SYNC_READ_CODES.has(error?.code)) continue;
        break;
      }
    }
    return this.#doc || this.#emptyDocument();
  }

  async #ensureInitialized() {
    const file = this.#file();
    if (this.#loadedFile === file) return false;
    if (!this.#loading || this.#loadingFile !== file) {
      this.#loadingFile = file;
      const promise = this.#loadOnce(file).finally(() => {
        if (this.#loading === promise) {
          this.#loading = null;
          this.#loadingFile = null;
        }
      });
      this.#loading = promise;
    }
    await this.#loading;
    return true;
  }

  async #loadOnce(file) {
    const initial = await this.#readDocument(file);
    await this.#markSpacesWithoutTabs(initial, file);
    this.#loadedFile = file;
  }

  async #refresh() {
    const initializedNow = await this.#ensureInitialized();
    if (!initializedNow) {
      this.#doc = await this.#readDocument();
    }
    return this.#doc;
  }

  async withLock(fn, file = this.#file()) {
    if (this.#lockContext.getStore() === file) {
      return fn();
    }
    const release = await acquireFileLock(file);
    try {
      return await this.#lockContext.run(file, fn);
    } finally {
      await release();
    }
  }

  async #markSpacesWithoutTabs(initial, file) {
    const hasTabs = initial.spaces.some((space) => (space.tabTargetIds || []).length > 0);
    if (!hasTabs) {
      this.#doc = initial;
      return;
    }
    const live = await this.#cdp
      .call("Target.getTargets")
      .then((result) => new Set((result.targetInfos || []).map((info) => info.targetId)))
      .catch(() => null);
    if (!live) {
      this.#doc = initial;
      return;
    }
    const needsMark = initial.spaces.some((space) => {
      const tabs = space.tabTargetIds || [];
      return tabs.length > 0 && !tabs.some((targetId) => live.has(targetId));
    });
    if (!needsMark) {
      this.#doc = await this.#readDocument(file);
      return;
    }
    const checkedIds = new Set(initial.spaces.flatMap((space) => space.tabTargetIds || []));
    await this.withLock(async () => {
      const doc = await this.#readDocument(file);
      let changed = false;
      for (const space of doc.spaces) {
        const tabs = space.tabTargetIds || [];
        if (tabs.length === 0) continue;
        const allCheckedAndDead = tabs.every(
          (targetId) => checkedIds.has(targetId) && !live.has(targetId),
        );
        if (!allCheckedAndDead) continue;
        space.tabTargetIds = [];
        space.tabTargetId = undefined;
        space.stale = true;
        changed = true;
      }
      this.#doc = doc;
      if (changed) await this.#writeDocument(file);
    }, file);
  }

  async #mutate(apply) {
    const file = this.#file();
    return this.withLock(async () => {
      this.#doc = await this.#readDocument(file);
      const result = await apply();
      await this.#writeDocument(file);
      return result;
    }, file);
  }

  async #writeDocument(file = this.#file()) {
    await atomicWriteFile(file, JSON.stringify(this.#doc, null, 2), "utf8");
  }

  peek(id) {
    const doc = this.#readDocumentSync();
    return doc.spaces.find((space) => space.id === id) || null;
  }

  peekAll() {
    return this.#readDocumentSync().spaces;
  }

  async all() {
    return (await this.#refresh()).spaces;
  }

  async get(id) {
    return (await this.#refresh()).spaces.find((space) => space.id === id) || null;
  }

  async nextId() {
    return (await this.#refresh()).nextId;
  }

  async findByName(name) {
    return (await this.#refresh()).spaces.find((space) => space.name === name) || null;
  }

  async add({ name, tabTargetId, ownership = AGENT }) {
    await this.#ensureInitialized();
    return this.#mutate(async () => {
      const existing = this.#doc.spaces.find((space) => space.name === name);
      if (existing) {
        Object.assign(existing, {
          stale: false,
          tabTargetId,
          tabTargetIds: tabTargetId ? [tabTargetId] : [],
        });
        return existing;
      }
      const id = this.#doc.nextId;
      const space = {
        id,
        name,
        taskId: name,
        tabTargetId,
        tabTargetIds: tabTargetId ? [tabTargetId] : [],
        createdBy: AGENT,
        ownership,
        controlHeldBy: ownership === AGENT ? "agent" : "user",
        createdAt: Date.now(),
      };
      this.#doc.spaces.push(space);
      this.#doc.nextId = id + 1;
      this.#doc.endpoint = this.#endpoint;
      return space;
    });
  }

  async update(id, patch) {
    await this.#ensureInitialized();
    return this.#mutate(async () => {
      const space = this.#doc.spaces.find((candidate) => candidate.id === id);
      if (!space) return null;
      Object.assign(space, patch);
      return space;
    });
  }

  async addTab(id, targetId) {
    await this.#ensureInitialized();
    return this.#mutate(async () => {
      const space = this.#doc.spaces.find((candidate) => candidate.id === id);
      if (!space) return null;
      const tabs = new Set(space.tabTargetIds || []);
      tabs.add(targetId);
      space.tabTargetIds = [...tabs];
      space.tabTargetId = space.tabTargetId || targetId;
      space.stale = false;
      return space;
    });
  }

  async remove(id) {
    await this.#ensureInitialized();
    await this.#mutate(async () => {
      this.#doc.spaces = this.#doc.spaces.filter((space) => space.id !== id);
    });
  }
}

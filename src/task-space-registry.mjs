import { acquireFileLock, atomicWriteFile, readFileAtomic } from "./file-lock.mjs";
import { taskSpaceFile } from "./paths.mjs";

const AGENT = "agent";

export class TaskSpaceRegistry {
  #cdp;
  #endpoint;
  #port;
  #doc = null;
  #loading = null;

  constructor(cdp, endpoint, { port } = {}) {
    this.#cdp = cdp;
    this.#endpoint = endpoint;
    this.#port = port;
  }

  #file() {
    return taskSpaceFile(this.#port);
  }

  async #load() {
    if (this.#doc) return;
    if (!this.#loading) {
      this.#loading = this.#loadOnce().finally(() => {
        this.#loading = null;
      });
    }
    await this.#loading;
  }

  async #loadOnce() {
    const initial = await this.#readDocument();
    await this.#markSpacesWithoutTabs(initial);
  }

  async #readDocument() {
    const empty = { endpoint: this.#endpoint, nextId: 1, spaces: [] };
    let doc;
    try {
      doc = JSON.parse(await readFileAtomic(this.#file(), "utf8"));
    } catch {
      return empty;
    }
    if (!doc || !Array.isArray(doc.spaces)) return empty;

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

  async #markSpacesWithoutTabs(initial) {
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
      this.#doc = initial;
      return;
    }
    const checkedIds = new Set(initial.spaces.flatMap((space) => space.tabTargetIds || []));
    const release = await this.#acquireLock();
    try {
      const doc = await this.#readDocument();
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
      if (changed) await this.#writeDocument();
    } finally {
      await release();
    }
  }

  async #acquireLock() {
    return acquireFileLock(this.#file());
  }

  async #mutate(apply) {
    const release = await this.#acquireLock();
    try {
      this.#doc = await this.#readDocument();
      const result = await apply();
      await this.#writeDocument();
      return result;
    } finally {
      await release();
    }
  }

  async #writeDocument() {
    await atomicWriteFile(this.#file(), JSON.stringify(this.#doc, null, 2), "utf8");
  }

  peek(id) {
    if (!this.#doc) return null;
    return this.#doc.spaces.find((space) => space.id === id) || null;
  }

  peekAll() {
    return this.#doc ? this.#doc.spaces : [];
  }

  async all() {
    await this.#load();
    return this.#doc.spaces;
  }

  async get(id) {
    await this.#load();
    return this.#doc.spaces.find((space) => space.id === id) || null;
  }

  async nextId() {
    await this.#load();
    return this.#doc.nextId;
  }

  async findByName(name) {
    await this.#load();
    return this.#doc.spaces.find((space) => space.name === name) || null;
  }

  async add({ name, tabTargetId, ownership = AGENT }) {
    await this.#load();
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
    await this.#load();
    return this.#mutate(async () => {
      const space = this.#doc.spaces.find((candidate) => candidate.id === id);
      if (!space) return null;
      Object.assign(space, patch);
      return space;
    });
  }

  async addTab(id, targetId) {
    await this.#load();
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
    await this.#load();
    await this.#mutate(async () => {
      this.#doc.spaces = this.#doc.spaces.filter((space) => space.id !== id);
    });
  }
}

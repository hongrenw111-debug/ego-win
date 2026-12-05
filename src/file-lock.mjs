import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_STALE_MS = 15000;
const RETRYABLE_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const MAX_RENAME_RETRIES = 25;

export async function readFileAtomic(file, encoding = "utf8") {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await readFile(file, encoding);
    } catch (error) {
      if (attempt >= 8) throw error;
      if (RETRYABLE_RENAME_CODES.has(error?.code)) {
        await new Promise((resolve) => setTimeout(resolve, 5 + attempt * 2));
        continue;
      }
      if (error?.code === "ENOENT") {
        const locked = await stat(`${file}.lock`).then(() => true, () => false);
        if (!locked) throw error;
        await new Promise((resolve) => setTimeout(resolve, 5 + attempt * 2));
        continue;
      }
      throw error;
    }
  }
}

export async function atomicWriteFile(file, content, options = "utf8") {
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}-${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, options);
    for (let attempt = 0; ; attempt += 1) {
      try {
        await rename(temporary, file);
        return;
      } catch (error) {
        if (!RETRYABLE_RENAME_CODES.has(error?.code)) throw error;
        if (attempt >= 3) {
          const backup = `${file}.${process.pid}-${randomUUID()}.bak`;
          let movedAside = false;
          try {
            try {
              await rename(file, backup);
              movedAside = true;
            } catch (moveError) {
              if (moveError?.code !== "ENOENT") throw moveError;
            }
            try {
              await rename(temporary, file);
            } catch (swapError) {
              if (movedAside) {
                await rename(backup, file).catch(() => {});
              }
              throw swapError;
            }
            if (movedAside) {
              await rm(backup, { force: true }).catch(() => {});
            }
            return;
          } catch (asideError) {
            if (!RETRYABLE_RENAME_CODES.has(asideError?.code) || attempt >= MAX_RENAME_RETRIES) {
              throw asideError;
            }
          }
        }
        if (attempt >= MAX_RENAME_RETRIES) throw error;
        const delay = Math.min(5 + attempt * 2, 25) + Math.floor(Math.random() * 5);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

function retryDelayMs() {
  return 15 + Math.floor(Math.random() * 25);
}

async function tryAcquireReapGuard(reapLockPath, staleMs) {
  try {
    const handle = await open(reapLockPath, "wx");
    try {
      await handle.writeFile(String(process.pid), "utf8");
    } finally {
      await handle.close();
    }
    return async () => {
      await rm(reapLockPath, { force: true }).catch(() => {});
    };
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    const info = await stat(reapLockPath).catch(() => null);
    if (info && Date.now() - info.mtimeMs > staleMs) {
      const deadPath = `${reapLockPath}.dead.${randomUUID()}`;
      try {
        await rename(reapLockPath, deadPath);
        await rm(deadPath, { force: true }).catch(() => {});
      } catch {}
    }
    return null;
  }
}

async function reapIfStillStale(lockPath, reapLockPath, staleMs) {
  const releaseGuard = await tryAcquireReapGuard(reapLockPath, staleMs);
  if (!releaseGuard) return false;
  try {
    const info = await stat(lockPath).catch(() => null);
    if (!info || Date.now() - info.mtimeMs <= staleMs) return false;
    const reapedPath = `${lockPath}.reap.${randomUUID()}`;
    try {
      await rename(lockPath, reapedPath);
      await rm(reapedPath, { force: true }).catch(() => {});
      return true;
    } catch {
      return false;
    }
  } finally {
    await releaseGuard();
  }
}

async function unlinkIfOwned(lockPath, token) {
  const current = await readFile(lockPath, "utf8").catch(() => null);
  if (current !== token) return;
  const releasedPath = `${lockPath}.release.${randomUUID()}`;
  try {
    await rename(lockPath, releasedPath);
    await rm(releasedPath, { force: true }).catch(() => {});
  } catch (error) {
    if (error?.code === "ENOENT") return;
    const after = await readFile(lockPath, "utf8").catch(() => null);
    if (after === token) {
      await rm(lockPath, { force: true }).catch(() => {});
    }
  }
}

export async function acquireFileLock(
  file,
  { timeoutMs = DEFAULT_TIMEOUT_MS, staleMs = DEFAULT_STALE_MS } = {},
) {
  const lockPath = `${file}.lock`;
  const reapLockPath = `${lockPath}.reap`;
  await mkdir(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;

  while (true) {
    const token = `${process.pid}:${randomUUID()}`;
    try {
      const handle = await open(lockPath, "wx");
      try {
        await handle.writeFile(token, "utf8");
      } catch (writeError) {
        await handle.close().catch(() => {});
        await rm(lockPath, { force: true }).catch(() => {});
        throw writeError;
      }
      await handle.close();
      const acquiredAt = Date.now();
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        if (Date.now() - acquiredAt >= staleMs / 2) {
          let guard = null;
          for (let attempt = 0; attempt < 5 && !guard; attempt += 1) {
            guard = await tryAcquireReapGuard(reapLockPath, staleMs).catch(() => null);
            if (!guard) await new Promise((resolve) => setTimeout(resolve, 20));
          }
          try {
            await unlinkIfOwned(lockPath, token);
          } finally {
            if (guard) await guard();
          }
          return;
        }
        await unlinkIfOwned(lockPath, token);
      };
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const info = await stat(lockPath).catch(() => null);
      if (info && Date.now() - info.mtimeMs > staleMs) {
        if (await reapIfStillStale(lockPath, reapLockPath, staleMs)) {
          continue;
        }
      }
      if (Date.now() > deadline) {
        throw new Error(`another ego-win process is writing ${file}; waited ${timeoutMs}ms`);
      }
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs()));
    }
  }
}

/**
 * Pins the identity the SDK uses for "the browser this script belongs to".
 *
 * `PageLedgerStore` derives its instance id from `process.ppid` and discards a
 * page ledger whose stored id differs, so that labels from a previous browser
 * session cannot be reused against a new one. Ego Lite satisfies this naturally:
 * the SDK runs as a child of the browser host, and that parent is stable across
 * invocations.
 *
 * In this port each invocation is a short-lived process spawned by an agent or
 * a shell, so the real parent changes every round and every page label would be
 * discarded. The browser itself is the stable identity, so this reports its
 * process id as the parent. The override is what makes `task.page("p1")` work
 * across rounds, which the upstream suite checks directly.
 */
export async function pinBrowserIdentity(cdp) {
  const browserPid = await readBrowserProcessId(cdp);
  if (browserPid === null) return null;
  try {
    Object.defineProperty(process, "ppid", {
      get: () => browserPid,
      configurable: true,
      enumerable: true,
    });
    if (process.ppid !== browserPid) {
      delete process.ppid;
      Object.defineProperty(process, "ppid", {
        value: browserPid,
        writable: true,
        configurable: true,
        enumerable: true,
      });
    }
  } catch {
    // An engine that forbids the override keeps the real parent, which only
    // costs cross-round page labels.
    return null;
  }
  return process.ppid === browserPid ? browserPid : null;
}

async function readBrowserProcessId(cdp) {
  try {
    const info = await cdp.call("SystemInfo.getProcessInfo");
    const browser = (info.processInfo || []).find(
      (entry) => entry.type === "browser" && Number.isInteger(entry.id),
    );
    return browser ? browser.id : null;
  } catch {
    return null;
  }
}

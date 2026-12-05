import test from "node:test";
import assert from "node:assert/strict";

import { pinBrowserIdentity } from "../src/host-identity.mjs";

function cdpReplying(result) {
  return {
    async call() {
      if (result instanceof Error) throw result;
      return result;
    },
  };
}

test("the browser process id becomes the pinned parent", async () => {
  const original = process.ppid;
  const originalDesc = Object.getOwnPropertyDescriptor(process, "ppid");
  try {
    const pinned = await pinBrowserIdentity(
      cdpReplying({ processInfo: [{ type: "browser", id: 4242 }, { type: "renderer", id: 9 }] }),
    );
    assert.equal(pinned, 4242);
    assert.equal(process.ppid, 4242);
  } finally {
    if (originalDesc) {
      Object.defineProperty(process, "ppid", originalDesc);
    } else {
      Object.defineProperty(process, "ppid", {
        value: original,
        writable: true,
        configurable: true,
      });
    }
  }
});

test("a browser without process info leaves the parent alone", async () => {
  const original = process.ppid;
  const pinned = await pinBrowserIdentity(cdpReplying({ processInfo: [] }));
  assert.equal(pinned, null);
  assert.equal(process.ppid, original);
});

test("a CDP failure leaves the parent alone", async () => {
  const original = process.ppid;
  const pinned = await pinBrowserIdentity(cdpReplying(new Error("channel closed")));
  assert.equal(pinned, null);
  assert.equal(process.ppid, original);
});

test("a browser entry without an id leaves the parent alone", async () => {
  const original = process.ppid;
  const pinned = await pinBrowserIdentity(cdpReplying({ processInfo: [{ type: "browser" }] }));
  assert.equal(pinned, null);
  assert.equal(process.ppid, original);
});

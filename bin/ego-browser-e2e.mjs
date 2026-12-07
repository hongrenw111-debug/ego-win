#!/usr/bin/env node
import { pathToFileURL } from "node:url";

import { pinBrowserIdentity } from "../src/host-identity.mjs";
import { WindowsBindings } from "../src/bindings.mjs";
import { connectCdp } from "../src/transport.mjs";
import { createCursor, isCursorOverlayEnabled } from "../src/cursor.mjs";
import {
  defaultPorts,
  ensureBrowser,
  findLiveEndpoint,
  headlessDefault,
} from "../src/chrome.mjs";

function parsePositiveMs(raw, fallback) {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

const GRACE_MS = parsePositiveMs(process.env.EGO_WIN_EXIT_GRACE_MS, 3000);

function argValue(argv, names) {
  for (let index = 0; index < argv.length; index += 1) {
    if (names.includes(argv[index])) return argv[index + 1];
  }
  return undefined;
}

async function readAll(stream) {
  if (stream.isTTY) return "";
  return new Promise((resolve, reject) => {
    let data = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      data += chunk;
    });
    stream.on("end", () => resolve(data));
    stream.on("error", reject);
  });
}

async function main() {
  const trace = (step) => {
    if (process.env.EGO_WIN_E2E_DEBUG) process.stderr.write(`[e2e] ${step}\n`);
  };
  trace("start");
  const argv = process.argv.slice(2);
  const sdkPath = argValue(argv, ["--sdk-path", "--sdk"]);
  const ports = defaultPorts();
  let endpoint = await findLiveEndpoint(ports);
  if (!endpoint) endpoint = await ensureBrowser({ port: ports[0] || 9333 });
  trace(`endpoint ${endpoint.port}`);

  const holder = { bindings: null };
  const cdp = await connectCdp(endpoint.wsUrl, {
    onMessage: (text) => holder.bindings?.onCDPMessage?.(text),
    onSendError: (message, code) =>
      holder.bindings?.onSendCDPMessageError?.(message, code),
    onResponse: (message) => holder.bindings?.observeResponse?.(message),
  });
  const headless = endpoint.headless ?? headlessDefault();
  const cursor = createCursor({
    cdp,
    isEnabled: () => isCursorOverlayEnabled({ headless }),
  });
  const bindings = await WindowsBindings.create({
    cdp,
    endpoint: endpoint.wsUrl,
    cursor,
    overlayEnabled: isCursorOverlayEnabled({ headless }),
    sweepUnclaimed: true,
    statePort: endpoint.port,
  });
  holder.bindings = bindings;
  trace("bindings ready");
  globalThis.ego = bindings;
  await pinBrowserIdentity(cdp);

  const sdkUrl = sdkPath
    ? pathToFileURL(sdkPath).href
    : new URL("../vendor/sdk/index.js", import.meta.url).href;
  const sdk = await import(sdkUrl);
  const code = await readAll(process.stdin);
  trace(`stdin ${code.length} chars`);
  sdk.installEgoSdk(globalThis);
  trace("sdk installed");
  try {
    trace("running script");
    return await sdk.runMain({ argv: [], stdinText: code });
  } finally {
    let cleanupTimer;
    try {
      await Promise.race([
        bindings.closeOwnedTabs().catch(() => {}),
        new Promise((resolve) => {
          cleanupTimer = setTimeout(resolve, 5000);
          cleanupTimer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(cleanupTimer);
    }
    await cursor.invalidate().catch(() => {});
    await sdk.disposeEgoSdk?.(globalThis).catch(() => {});
    cdp.close();
  }
}

main()
  .then((code) => {
    process.exitCode = code ?? 0;
  })
  .catch((error) => {
    process.stderr.write(`${error?.stack || error?.message || error}\n`);
    process.exitCode = 1;
  })
  .finally(() => {
    setTimeout(() => process.exit(process.exitCode ?? 0), GRACE_MS).unref();
  });

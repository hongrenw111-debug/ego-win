import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { pinBrowserIdentity } from "./host-identity.mjs";
import { WindowsBindings } from "./bindings.mjs";
import { connectCdp } from "./transport.mjs";
import { createCursor } from "./cursor.mjs";
import { defaultPorts, ensureBrowser, findLiveEndpoint } from "./chrome.mjs";
import { clearOwnedBrowser, isOwned, readOwnedBrowser } from "./ownership.mjs";
import { parsePort } from "./paths.mjs";
import {
  listSecrets,
  normalizeHost,
  removeSecret,
  revealSecret,
  secretsFile,
  setSecret,
} from "./secrets.mjs";

const here = dirname(fileURLToPath(import.meta.url));
function sdkPath() {
  return process.env.EGO_WIN_SDK || join(here, "..", "vendor", "sdk", "index.js");
}

export function parseConnectPort(raw) {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw userError("--connect requires a port or URL");
  }
  const value = raw.trim();
  const direct = parsePort(value);
  if (direct !== null) return direct;
  const normalized = value.includes("://") ? value : `http://${value}`;
  let url;
  try {
    url = new URL(normalized);
  } catch {
    throw userError(`invalid --connect value: ${raw}`);
  }
  if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol)) {
    throw userError(`invalid --connect value: ${raw}`);
  }
  let rawPort = url.port;
  if (!rawPort) {
    const afterScheme = normalized.slice(normalized.indexOf("://") + 3);
    const authority = afterScheme.split(/[/?#\\]/, 1)[0];
    const hostPort = authority.includes("@")
      ? authority.slice(authority.lastIndexOf("@") + 1)
      : authority;
    const match = hostPort.startsWith("[")
      ? hostPort.match(/^\[[^\]]+\]:(\d+)$/)
      : hostPort.match(/:(\d+)$/);
    rawPort = match?.[1] || "";
  }
  if (!rawPort) {
    throw userError(`invalid --connect value: ${raw} (missing port 1..65535)`);
  }
  const port = parsePort(rawPort);
  if (port === null) {
    throw userError(`invalid --connect value: ${raw}`);
  }
  return port;
}

export function extractConnectPort(argv) {
  const index = argv.findIndex(
    (flag) =>
      flag === "--connect" ||
      flag === "-c" ||
      flag.startsWith("--connect=") ||
      flag.startsWith("-c="),
  );
  if (index < 0) return null;
  const token = argv[index];
  const value = token.startsWith("--connect=")
    ? token.slice("--connect=".length)
    : token.startsWith("-c=")
      ? token.slice("-c=".length)
      : argv[index + 1];
  if (!value || value.startsWith("-")) {
    throw userError("--connect requires a port or URL");
  }
  return parseConnectPort(value);
}

export async function resolveOwnedRecord(endpoint, statePort = endpoint?.port) {
  const primaryPort = parsePort(statePort) ?? parsePort(endpoint?.port);
  const primary = await readOwnedBrowser(primaryPort);
  if (isOwned(primary, endpoint)) return { owned: primary, clearPort: primaryPort };
  if (primaryPort !== null) {
    const fallback = await readOwnedBrowser(null);
    if (isOwned(fallback, endpoint)) return { owned: fallback, clearPort: null };
  }
  return { owned: null, clearPort: primaryPort };
}

export async function resolveEndpoint(argv) {
  const connectPort = extractConnectPort(argv);
  if (connectPort !== null) {
    return ensureBrowser({ port: connectPort });
  }
  const ports = defaultPorts();
  const live = await findLiveEndpoint(ports);
  if (live) {
    await warnAboutForeignTabs(live);
    return { ...live, started: false };
  }
  return ensureBrowser({ port: ports[0] || 9333 });
}

async function warnAboutForeignTabs(endpoint) {
  if (process.env.EGO_WIN_QUIET === "1") return;
  try {
    const pages = await fetch(`http://127.0.0.1:${endpoint.port}/json/list`, {
      signal: AbortSignal.timeout(800),
    }).then((response) => response.json());
    const count = (pages || []).filter((page) => page.type === "page").length;
    const { owned } = await resolveOwnedRecord(endpoint);
    if (count > 3 && !owned) {
      process.stderr.write(
        `warning: the browser on port ${endpoint.port} already has ${count} tabs and ` +
          "ego-win did not start it. Leftover tabs can stall a new task space; " +
          "close that browser, or point this run at another port with EGO_WIN_PORT.\n",
      );
    }
  } catch {}
}

export async function main(argv = process.argv.slice(2)) {
  if (argv[0] === "secret") return await secretCommand(argv.slice(1));

  const connectPort = extractConnectPort(argv);
  const targetPorts = connectPort !== null ? [connectPort] : defaultPorts();

  if (argv.includes("--status")) {
    const endpoint = await findLiveEndpoint(targetPorts);
    process.stdout.write(
      `${JSON.stringify(endpoint || { running: false }, null, 2)}\n`,
    );
    return 0;
  }
  if (argv.includes("--stop")) {
    const endpoint = await findLiveEndpoint(targetPorts);
    if (!endpoint) {
      process.stdout.write("no ego-win browser is running\n");
      return 0;
    }
    const { owned, clearPort } = await resolveOwnedRecord(endpoint);
    if (!owned) {
      process.stderr.write(
        `refusing to stop the browser on port ${endpoint.port}: ego-win did not start it.\n` +
          "Close that browser yourself, or stop the process that owns it.\n",
      );
      return 2;
    }
    const cdp = await connectCdp(endpoint.wsUrl);
    await cdp.call("Browser.close").catch(() => {});
    cdp.close();
    await clearOwnedBrowser(clearPort);
    process.stdout.write(`stopped browser on port ${endpoint.port}\n`);
    return 0;
  }

  const endpoint = await resolveEndpoint(argv);
  const holder = { bindings: null };
  const cdp = await connectCdp(endpoint.wsUrl, {
    onMessage: (text) => holder.bindings?.onCDPMessage?.(text),
    onSendError: (message, code) =>
      holder.bindings?.onSendCDPMessageError?.(message, code),
    onResponse: (message) => holder.bindings?.observeResponse?.(message),
  });
  const cursor = createCursor({
    cdp,
    isEnabled: () => process.env.EGO_WIN_CURSOR !== "0",
  });
  const bindings = await WindowsBindings.create({
    cdp,
    endpoint: endpoint.wsUrl,
    cursor,
    overlayEnabled: process.env.EGO_WIN_CURSOR !== "0",
    sweepUnclaimed: endpoint.started === true,
    statePort: endpoint.port,
  });
  holder.bindings = bindings;

  globalThis.ego = bindings;
  globalThis.credential = async (host) => revealSecret(host);
  globalThis.snapshotFast = async (taskOrPage, options = {}) => {
    const page =
      taskOrPage && typeof taskOrPage.page === "function"
        ? taskOrPage.page("p1")
        : taskOrPage && typeof taskOrPage.snapshot === "function"
          ? taskOrPage
          : null;
    if (!page) {
      throw new Error(
        "snapshotFast needs a page: await snapshotFast(task.page('p1'))",
      );
    }
    return page.snapshot({
      scope: "only_within_viewport",
      ...options,
      includeStableLocator: false,
    });
  };
  await pinBrowserIdentity(cdp);

  const code = await readAll(process.stdin);
  const sdk = await import(pathToFileURL(sdkPath()).href);
  sdk.installEgoSdk(globalThis);
  try {
    return await sdk.runMain({ argv: [], stdinText: code });
  } finally {
    let cleanupTimer;
    try {
      await Promise.race([
        bindings
          .closeOwnedTabs({
            includeUnattributed: endpoint.started === true,
          })
          .catch(() => {}),
        new Promise((resolve) => {
          cleanupTimer = setTimeout(resolve, 3000);
          cleanupTimer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(cleanupTimer);
    }
    await sdk.disposeEgoSdk?.(globalThis).catch(() => {});
    cdp.close();
  }
}

function readAll(stream) {
  return new Promise((resolve, reject) => {
    if (stream.isTTY) {
      resolve("");
      return;
    }
    let data = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      data += chunk;
    });
    stream.on("end", () => resolve(data));
    stream.on("error", reject);
  });
}

function userError(message) {
  const error = new Error(message);
  error.userFacing = true;
  return error;
}

const SECRET_USAGE = `Usage:
  ego-win secret set <host> --username <name>   read the password from stdin
  ego-win secret list                          hosts and usernames only
  ego-win secret check <host>                  whether an entry exists
  ego-win secret remove <host>

Passwords are encrypted with Windows DPAPI, so only this Windows account on this
machine can read them, and they are never taken from the command line. Inside a
script, call \`await credential("<host>")\` and fill a login form with it.`;

async function secretCommand(argv) {
  const [action, host, ...rest] = argv;
  if (
    action === undefined ||
    action === "--help" ||
    action === "-h" ||
    !["set", "list", "check", "remove"].includes(action)
  ) {
    process.stdout.write(`${SECRET_USAGE}\n`);
    return action === undefined || action.startsWith("-") ? 0 : 2;
  }

  if (action === "list") {
    const entries = await listSecrets();
    if (entries.length === 0) {
      process.stdout.write(`no stored credentials (${secretsFile()})\n`);
      return 0;
    }
    for (const entry of entries) {
      process.stdout.write(`${entry.host}\t${entry.username}\t${entry.updatedAt}\n`);
    }
    return 0;
  }

  if (action === "check") {
    const hostValue = host ? normalizeHost(host) : "";
    const found = (await listSecrets()).some((entry) => entry.host === hostValue);
    process.stdout.write(found ? "present\n" : "absent\n");
    return found ? 0 : 1;
  }

  if (action === "remove") {
    if (!host) throw userError("secret remove requires a host");
    const removed = await removeSecret(host);
    process.stdout.write(removed ? `removed ${normalizeHost(host)}\n` : "no such entry\n");
    return removed ? 0 : 1;
  }

  const usernameIndex = rest.findIndex(
    (flag) => flag === "--username" || flag === "-u",
  );
  const username = usernameIndex >= 0 ? rest[usernameIndex + 1] : undefined;
  if (!host) throw userError("secret set requires a host");
  if (!username) throw userError("secret set requires --username");
  const password = (await readAll(process.stdin)).replace(/\r?\n$/, "");
  if (password.length === 0) {
    throw userError(
      `secret set expects the password on stdin, for example:
  printf '%s' "$PASSWORD" | ego-win secret set ${host} --username ${username}`,
    );
  }
  const saved = await setSecret({ host, username, password });
  process.stdout.write(
    `stored ${saved.host} for ${saved.username} (${secretsFile()})\n`,
  );
  return 0;
}

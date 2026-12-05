import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { endpointFile } from "./paths.mjs";

export async function recordOwnedBrowser({ port, wsUrl, pid }, statePort) {
  const file = endpointFile(statePort);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(
    file,
    JSON.stringify({ port, wsUrl, pid, owned: true, startedAt: new Date().toISOString() }, null, 2),
    "utf8",
  );
}

export async function readOwnedBrowser(statePort) {
  try {
    const record = JSON.parse(await readFile(endpointFile(statePort), "utf8"));
    return record?.owned ? record : null;
  } catch {
    return null;
  }
}

export async function clearOwnedBrowser(statePort) {
  await rm(endpointFile(statePort), { force: true }).catch(() => {});
}

export function isOwned(record, endpoint) {
  if (!record || !endpoint) return false;
  return record.wsUrl === endpoint.wsUrl;
}

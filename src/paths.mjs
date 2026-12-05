import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function parsePort(value) {
  if (value === undefined || value === null || value === "") return null;
  const text = String(value).trim();
  if (!/^\d+$/.test(text)) return null;
  const port = Number(text);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

export function configuredPort() {
  return parsePort(process.env.EGO_WIN_PORT);
}

export function resolveDataDir() {
  return (
    process.env.EGO_WIN_DATA_DIR ||
    join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "ego-win")
  );
}

// Resolved per call because the upstream E2E runner sets EGO_BROWSER_STATE_DIR
// after module import.
export function stateDir(port = configuredPort()) {
  const base = process.env.EGO_BROWSER_STATE_DIR || join(resolveDataDir(), "state");
  const validPort = parsePort(port);
  return validPort ? join(base, `port-${validPort}`) : base;
}

export function taskSpaceFile(port = configuredPort()) {
  return join(stateDir(port), "task-spaces.json");
}

export function endpointFile(port = configuredPort()) {
  return join(stateDir(port), "endpoint.json");
}

export function resolveProfileDir() {
  return resolve(process.env.EGO_WIN_PROFILE_DIR || join(resolveDataDir(), "profile"));
}

export function secretsDir() {
  return join(resolveDataDir(), "secrets");
}

export function secretsFile() {
  return join(secretsDir(), "vault.json");
}

export function findBinaryOverride() {
  return process.env.EGO_WIN_CHROME || null;
}

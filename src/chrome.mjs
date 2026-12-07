import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import { acquireFileLock } from "./file-lock.mjs";
import {
  findBinaryOverride,
  parsePort,
  resolveDataDir,
  resolveProfileDir,
  stateDir,
} from "./paths.mjs";
import { recordOwnedBrowser } from "./ownership.mjs";

function candidates() {
  const programFiles = process.env.ProgramFiles || "C:\\Program Files";
  const programFilesX86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const localAppData = process.env.LOCALAPPDATA || "";
  return [
    join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
    join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
    localAppData ? join(localAppData, "Google", "Chrome", "Application", "chrome.exe") : "",
    join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
    join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"),
    localAppData ? join(localAppData, "Microsoft", "Edge", "Application", "msedge.exe") : "",
    join(programFiles, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
  ].filter(Boolean);
}

export function findBrowserBinary(preferred = null) {
  const override = findBinaryOverride();
  if (override) {
    if (!existsSync(override)) {
      const error = new Error(`EGO_WIN_CHROME binary does not exist: ${override}`);
      error.userFacing = true;
      throw error;
    }
    return override;
  }
  const all = candidates();
  if (preferred) {
    const match = all.find((path) => path.toLowerCase().includes(preferred.toLowerCase()));
    if (match && existsSync(match)) return match;
  }
  for (const path of all) {
    if (existsSync(path)) return path;
  }
  return null;
}

export async function probeEndpoint(port) {
  const validPort = parsePort(port);
  if (validPort === null) return null;
  try {
    const response = await fetch(`http://127.0.0.1:${validPort}/json/version`, {
      signal: AbortSignal.timeout(700),
    });
    if (!response.ok) return null;
    const info = await response.json();
    return info.webSocketDebuggerUrl
      ? { port: validPort, wsUrl: info.webSocketDebuggerUrl, browser: info.Browser || "Chromium" }
      : null;
  } catch {
    return null;
  }
}

export async function findLiveEndpoint(ports = defaultPorts()) {
  for (const port of ports) {
    const found = await probeEndpoint(port);
    if (found) return found;
  }
  return null;
}

export function defaultPorts() {
  const raw = process.env.EGO_WIN_PORT;
  if (raw === undefined || raw.trim() === "") return [9333, 9222, 9223];
  const port = parsePort(raw);
  if (port === null) {
    const error = new Error(`invalid EGO_WIN_PORT: ${raw} (expected integer 1..65535)`);
    error.userFacing = true;
    throw error;
  }
  return [port];
}

export function headlessDefault() {
  return process.env.EGO_WIN_HEADED !== "1";
}

export async function ensureBrowser({ port = 9333, headless } = {}) {
  const validPort = parsePort(port);
  if (validPort === null) {
    const error = new Error(`invalid port: ${port} (expected integer 1..65535)`);
    error.userFacing = true;
    throw error;
  }
  const live = await probeEndpoint(validPort);
  if (live) return { ...live, started: false };

  const release = await acquireFileLock(join(stateDir(validPort), "browser-launch"), {
    timeoutMs: 30000,
    staleMs: 35000,
  });
  try {
    const liveAfterLock = await probeEndpoint(validPort);
    if (liveAfterLock) return { ...liveAfterLock, started: false };
    return await launchBrowser(validPort, headless);
  } finally {
    await release();
  }
}

async function launchBrowser(validPort, headless) {
  const binary = findBrowserBinary();
  if (!binary) {
    throw new Error("no compatible Chromium browser (Chrome/Edge/Brave) found");
  }
  const useHeadless = headless === undefined ? headlessDefault() : headless;
  const profileDir = resolveProfileDir();
  await mkdir(profileDir, { recursive: true });
  await mkdir(resolveDataDir(), { recursive: true });

  const args = [
    `--remote-debugging-port=${validPort}`,
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-features=Translate,MediaRouter,OptimizationHints",
    "--disable-background-networking",
    "--disable-component-update",
    `--window-size=${process.env.EGO_WIN_WINDOW_SIZE || "1280,800"}`,
  ];
  if (useHeadless) {
    args.push("--headless=new", "--disable-gpu", "--hide-scrollbars");
  }
  args.push("about:blank");

  const spawnedAt = Date.now();
  let child;
  try {
    child = spawn(binary, args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
  } catch (error) {
    throw new Error(`failed to launch browser (${binary}): ${error.message}`, {
      cause: error,
    });
  }
  let spawnError = null;
  let exitInfo = null;
  child.on("error", (error) => {
    spawnError = error;
  });
  child.on("exit", (code, signal) => {
    exitInfo = { code, signal };
  });
  child.unref();

  const childExited = () => {
    if (exitInfo) return exitInfo;
    if (child.exitCode !== null || child.signalCode !== null) {
      return { code: child.exitCode, signal: child.signalCode };
    }
    return null;
  };

  const isChildDead = () => {
    if (childExited()) return true;
    if (!child.pid) return true;
    try {
      process.kill(child.pid, 0);
      return false;
    } catch (error) {
      return error?.code === "ESRCH";
    }
  };

  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    if (spawnError) {
      throw new Error(`failed to launch browser (${binary}): ${spawnError.message}`, {
        cause: spawnError,
      });
    }
    const exitedBeforeProbe = childExited();
    if (exitedBeforeProbe) {
      const liveAfterExit = await probeEndpoint(validPort);
      if (liveAfterExit) return { ...liveAfterExit, started: false };
      const detail =
        exitedBeforeProbe.signal !== null
          ? `signal ${exitedBeforeProbe.signal}`
          : `code ${exitedBeforeProbe.code}`;
      throw new Error(
        `browser exited early (${detail}) before exposing CDP on port ${validPort}; ` +
          `another browser instance may already be using ${profileDir}`,
      );
    }
    const found = await probeEndpoint(validPort);
    if (found) {
      if (!spawnError && !isChildDead()) {
        const elapsed = Date.now() - spawnedAt;
        if (elapsed < 300) {
          const settleMs = Math.max(150, 300 - elapsed);
          await new Promise((resolve) => {
            const done = () => {
              clearTimeout(timer);
              child.off("exit", done);
              child.off("error", done);
              resolve();
            };
            const timer = setTimeout(done, settleMs);
            child.once("exit", done);
            child.once("error", done);
          });
        }
      }
      if (spawnError || isChildDead()) return { ...found, started: false };
      await recordOwnedBrowser(
        { port: validPort, wsUrl: found.wsUrl, pid: child.pid },
        validPort,
      );
      return {
        ...found,
        started: true,
        pid: child.pid,
        binary,
        profileDir,
        headless: useHeadless,
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`browser did not expose CDP on port ${validPort} within 25s`);
}

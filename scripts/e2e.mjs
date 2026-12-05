#!/usr/bin/env node
import { spawn } from "node:child_process";
import { chmod, copyFile, mkdir } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(here);
const upstream = process.env.EGO_UPSTREAM_DIR || join(root, "vendor", "upstream");
const packageDir = join(upstream, "package", "ego-browser");
const runner = join(packageDir, "scripts", "run-real-browser-e2e.mjs");

// Node's spawn on Windows does not resolve PATHEXT for bare `npm`.
const shimDir = join(root, ".ego-run", "bin");
await mkdir(shimDir, { recursive: true });
for (const filename of ["npm.cmd", "npm.js"]) {
  const target = join(shimDir, filename);
  await copyFile(join(here, "shims", filename), target);
  await chmod(target, 0o755);
}

const child = spawn(process.execPath, [runner], {
  cwd: packageDir,
  stdio: "inherit",
  env: {
    ...process.env,
    EGO_BROWSER_REAL_E2E_CLI: process.execPath,
    EGO_REAL_E2E_ENTRY: join(root, "bin", "ego-browser-e2e.mjs"),
    PATH: [shimDir, dirname(process.execPath), process.env.PATH || ""]
      .filter(Boolean)
      .join(delimiter),
  },
});
child.on("exit", (code) => {
  process.exitCode = code ?? 1;
});

#!/usr/bin/env node
// Shims `npm` for the upstream E2E runner. Node's `spawn` does not resolve
// PATHEXT, so a bare `npm` fails on Windows where the real launcher is npm.cmd.
// This file sits on PATH as `npm` (no extension, executable through node).
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";

const nodeDir = dirname(process.execPath);
const npmCli = join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js");

const result = spawnSync(process.execPath, [npmCli, ...process.argv.slice(2)], {
  stdio: "inherit",
});
process.exit(result.status ?? 1);

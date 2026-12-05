#!/usr/bin/env node
// Rebuilds the vendored SDK bundle from the pinned upstream commit.
//
// The build is run rather than copied by hand so the vendored bundle is
// reproducible from its recorded provenance. Two Windows details are handled
// here because they break the upstream build otherwise:
//
//   1. Git checks out these files with CRLF, and the guide renderer matches
//      frontmatter with an LF-only regex, so the build fails on a fresh clone.
//   2. `npm` is npm.cmd on Windows, which Node's spawn will not resolve.
import { spawn } from "node:child_process";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(here);
const vendorDir = join(root, "vendor");
const checkout = join(vendorDir, ".sdk-build");
const sdkDir = join(vendorDir, "sdk");
const SOURCE = join(sdkDir, "SOURCE.txt");

const commit = await readPinnedCommit();

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: "inherit", ...options });
    child.on("error", reject);
    child.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`${command} exited ${code}`)),
    );
  });
}

function npmCli() {
  return join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js");
}

async function readPinnedCommit() {
  const raw = await readFile(SOURCE, "utf8").catch(() => "");
  const match = raw.match(/commit:\s*([0-9a-f]{40})/);
  if (!match) {
    throw new Error(`no pinned upstream commit found in ${SOURCE}`);
  }
  return match[1];
}

async function main() {
  if (!existsSync(npmCli())) {
    throw new Error(`npm CLI not found next to node at ${npmCli()}`);
  }
  await rm(checkout, { recursive: true, force: true });
  await mkdir(checkout, { recursive: true });

  console.log(`== clone citrolabs/ego-lite @ ${commit} ==`);
  await run("git", ["clone", "--quiet", "https://github.com/citrolabs/ego-lite.git", checkout]);
  await run("git", ["checkout", "--quiet", commit], { cwd: checkout });
  await normalizeLineEndings(join(checkout, "package", "ego-browser"));

  const packageDir = join(checkout, "package", "ego-browser");
  console.log("== npm install ==");
  await run(process.execPath, [npmCli(), "install", "--silent"], { cwd: packageDir });
  console.log("== npm run build ==");
  await run(process.execPath, [npmCli(), "run", "build"], { cwd: packageDir });

  await cp(join(packageDir, "dist", "out", "index.js"), join(sdkDir, "index.js"));
  await cp(join(checkout, "LICENSE"), join(sdkDir, "LICENSE.upstream"));
  console.log(`== vendored ${join(sdkDir, "index.js")} ==`);
}

async function normalizeLineEndings(directory) {
  const { readdir, stat } = await import("node:fs/promises");
  const extensions = new Set([".md", ".ts", ".mjs", ".js", ".json", ".yml"]);
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      await normalizeLineEndings(path);
      continue;
    }
    if (!extensions.has(entry.name.slice(entry.name.lastIndexOf(".")))) continue;
    const info = await stat(path);
    if (info.size > 4_000_000) continue;
    const raw = await readFile(path, "utf8");
    if (!raw.includes("\r\n")) continue;
    await writeFile(path, raw.replace(/\r\n/g, "\n"), "utf8");
  }
}

await main();

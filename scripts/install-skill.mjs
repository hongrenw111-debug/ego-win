#!/usr/bin/env node
import { chmod, copyFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(here);

const argv = process.argv.slice(2);
const name = valueOf("--name") || "ego-win";
const force = argv.includes("--force");
const skillsRoot =
  valueOf("--skills-dir") ||
  process.env.EGO_WIN_SKILLS_DIR ||
  join(homedir(), ".agents", "skills");
const binDir = valueOf("--bin-dir") || join(root, "bin");

function valueOf(flag) {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
}

async function main() {
  if (!/^[a-zA-Z0-9._-]+$/.test(name) || name === "." || name === "..") {
    throw new Error(`invalid --name value: ${name}`);
  }
  const skillSource = join(root, "skills", "ego-win");
  const skillTarget = join(skillsRoot, name);
  if (existsSync(skillTarget) && !force) {
    const existing = await readFile(join(skillTarget, "SKILL.md"), "utf8").catch(() => "");
    if (!existing.includes("ego-win")) {
      throw new Error(
        `${skillTarget} already exists and does not belong to ego-win. ` +
          `Re-run with --name <other> to install alongside it, or --force to replace it.`,
      );
    }
  }
  await rm(skillTarget, { recursive: true, force: true });
  await mkdir(skillTarget, { recursive: true });
  for (const entry of await readdir(skillSource)) {
    await copyFile(join(skillSource, entry), join(skillTarget, entry));
  }

  const command = join(binDir, `${name}.cmd`);
  await mkdir(binDir, { recursive: true });
  await writeFile(
    command,
    `@echo off\r\nnode "${join(root, "bin", "ego-browser.mjs")}" %*\r\n`,
    "utf8",
  );
  const shellCommand = join(binDir, name);
  await writeFile(
    shellCommand,
    `#!/bin/sh\nexec node "${join(root, "bin", "ego-browser.mjs")}" "$@"\n`,
    "utf8",
  );
  await chmod(shellCommand, 0o755);

  process.stdout.write(`skill:   ${skillTarget}\n`);
  process.stdout.write(`command: ${command}\n`);
  if (!(process.env.PATH || "").toLowerCase().includes(binDir.toLowerCase())) {
    process.stdout.write(
      `\n${binDir} is not on PATH. Add it to use \`${name}\` directly, or run\n` +
        `  node ${join(root, "bin", "ego-browser.mjs")} < script.js\n`,
    );
  }
}

await main();

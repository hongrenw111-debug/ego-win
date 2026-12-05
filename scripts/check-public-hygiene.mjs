#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(here);

const EXPECTED_SDK_SHA256 =
  "8eec6b9fae7dbb30f78a4044673f647b6c30e78fd59957cb053121ce56653a20";

const SKIP_DIRS = new Set([".git", "node_modules", ".ego-run", "vendor"]);
const BINARY_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".pdf",
  ".zip",
  ".db",
  ".sqlite",
  ".exe",
  ".dll",
]);
const NO_BOM_NAMES = new Set(["LICENSE"]);
const NO_BOM_EXTS = new Set([
  ".json",
  ".md",
  ".yml",
  ".yaml",
  ".mjs",
  ".js",
  ".ts",
  ".html",
  ".css",
  ".txt",
  ".cmd",
]);

const LEAK_RULES = [
  {
    name: "Windows user directory path",
    regex: new RegExp("[A-Za-z]:[\\\\/]{1,2}Users[\\\\/]{1,2}", "i"),
  },
  {
    name: "Local macOS/Linux username path",
    regex: new RegExp("/(?:Users|home)/" + "Ra(?:[\\\\/]|\\b)", "i"),
  },
  {
    name: "Local drive path (D:)",
    regex: new RegExp("(?<![A-Za-z0-9_])D:[\\\\/]{1,2}[^\\s\"'`<>|]+", "i"),
  },
  {
    name: "Hardcoded local agent skills path",
    regex: new RegExp("(?:kimi" + "-code|\\.z" + "code|\\.dsh[\\\\/])", "i"),
  },
  {
    name: "Secret key prefix (sk-)",
    regex: new RegExp("\\b" + "sk" + "-[A-Za-z0-9_-]{6,}"),
  },
  {
    name: "GitHub token prefix",
    regex: new RegExp("\\b(?:" + "ghp" + "_|" + "gho" + "_|github_" + "pat_)[A-Za-z0-9_]{10,}"),
  },
  {
    name: "Google API key prefix (AIza)",
    regex: new RegExp("\\b" + "AI" + "za[0-9A-Za-z_-]{20,}"),
  },
  {
    name: "AWS access key prefix (AKIA)",
    regex: new RegExp("\\b" + "AK" + "IA[0-9A-Z]{16}\\b"),
  },
  {
    name: "Slack token prefix",
    regex: new RegExp("\\b" + "xox" + "[bp]-[A-Za-z0-9-]{10,}"),
  },
  {
    name: "Hardcoded Bearer token",
    regex: new RegExp("\\b" + "Bea" + "rer\\s+[A-Za-z0-9._~+/=-]{8,}"),
  },
  {
    name: "Private key PEM block",
    regex: new RegExp("-----" + "BEGIN\\s+[A-Z ]*PRIVATE\\s+KEY-----"),
  },
  {
    name: "Sensitive Cookie header",
    regex: new RegExp("(?:^|[\\s\"'])(?:Set-)?" + "Cookie\\s*:\\s*[^;\\r\\n\"']{16,}", "i"),
  },
  {
    name: "Local proxy or private gateway port leak",
    regex: new RegExp(
      "(?:127\\.0\\.0\\.1|localhost):(?:78" + "96|83" + "25|83" + "17|87" + "71)\\b|\\b78" + "96\\b",
    ),
  },
];

const ALLOWED_EMAILS = new Set(["hongrenw111@gmail.com"]);
const ALLOWED_EMAIL_DOMAINS = new Set([
  "example.com",
  "example.org",
  "example.net",
  "corp.test",
  "test.local",
]);
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

function git(args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" });
}

function hasGitRepo() {
  return existsSync(join(root, ".git"));
}

async function walkFallback(dir, out = []) {
  const entries = await readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const abs = join(dir, entry.name);
    const relPosix = relative(root, abs).replace(/\\/g, "/");
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      await walkFallback(abs, out);
    } else if (entry.isFile()) {
      const name = entry.name;
      if (name === ".env" || (name.startsWith(".env.") && name !== ".env.example")) continue;
      if (name.endsWith(".log") || BINARY_EXTS.has(extname(name).toLowerCase())) continue;
      out.push(relPosix);
    }
  }
  return out;
}

async function listFiles() {
  if (hasGitRepo()) {
    try {
      const raw = git(["ls-files", "--cached", "--others", "--exclude-standard", "-z"]);
      return raw
        .split("\0")
        .filter(Boolean)
        .filter((relPath) => !relPath.startsWith("vendor/"));
    } catch {
      // Fall through to filesystem walk if git is unavailable
    }
  }
  return walkFallback(root);
}

async function checkGitignore(findings) {
  const text = await readFile(join(root, ".gitignore"), "utf8").catch(() => "");
  const required = [".env", ".ego-run/", "node_modules/"];
  for (const entry of required) {
    if (!text.split(/\r?\n/).some((line) => line.trim() === entry)) {
      findings.push(`.gitignore: missing required ignore rule "${entry}"`);
    }
  }
}

async function main() {
  const findings = [];
  const files = await listFiles();

  await checkGitignore(findings);

  for (const relPath of files) {
    let raw;
    try {
      raw = await readFile(join(root, relPath));
    } catch {
      continue;
    }
    if (
      (NO_BOM_NAMES.has(basename(relPath)) || NO_BOM_EXTS.has(extname(relPath).toLowerCase())) &&
      raw.length >= 3 &&
      raw[0] === 0xef &&
      raw[1] === 0xbb &&
      raw[2] === 0xbf
    ) {
      findings.push(`${relPath}:1: UTF-8 BOM detected (must be UTF-8 without BOM)`);
    }
    const text = raw.toString("utf8");
    const lines = text.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      for (const rule of LEAK_RULES) {
        if (rule.regex.test(line)) {
          findings.push(`${relPath}:${index + 1}: ${rule.name}`);
        }
      }
      EMAIL_RE.lastIndex = 0;
      let em;
      while ((em = EMAIL_RE.exec(line)) !== null) {
        const addr = em[0].toLowerCase();
        const domain = addr.split("@")[1] || "";
        if (!ALLOWED_EMAILS.has(addr) && !ALLOWED_EMAIL_DOMAINS.has(domain)) {
          findings.push(`${relPath}:${index + 1}: Unexpected email address (${addr})`);
        }
      }
    }
  }

  const sdkBytes = await readFile(join(root, "vendor", "sdk", "index.js"));
  const sdkHash = createHash("sha256").update(sdkBytes).digest("hex");
  if (sdkHash !== EXPECTED_SDK_SHA256) {
    findings.push(
      `vendor/sdk/index.js: SHA-256 mismatch (got ${sdkHash}, expected ${EXPECTED_SDK_SHA256})`,
    );
  }

  if (hasGitRepo()) {
    try {
      const vendorStatus = git([
        "status",
        "--porcelain",
        "--",
        "vendor/sdk/index.js",
        "vendor/upstream",
      ]).trim();
      if (vendorStatus.length > 0) {
        findings.push(`vendor directory modified:\n${vendorStatus}`);
      }
    } catch {
      // Skip git porcelain check if git binary is unavailable
    }
  }

  if (findings.length > 0) {
    process.stderr.write(`public hygiene check FAILED (${findings.length} finding(s)):\n`);
    for (const finding of findings) {
      process.stderr.write(`  - ${finding}\n`);
    }
    process.exitCode = 1;
    return;
  }

  process.stdout.write(
    `public hygiene check PASS (${files.length} files scanned, 0 leaks, 0 BOMs, vendor/sdk/index.js sha256 verified)\n`,
  );
}

await main();

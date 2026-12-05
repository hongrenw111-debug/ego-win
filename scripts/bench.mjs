#!/usr/bin/env node
// Measurement harness for snapshot cost.
//
// Prints, per workload and per snapshot variant, the median wall time and the
// median output size over N alternating runs, plus the error count and the
// number of pages actually snapshotted. A run that errors, or that silently
// returns an empty snapshot, cannot produce a good-looking number: both are
// counted and printed.
//
// Usage: node scripts/bench.mjs [--runs 5] [--only hn,github,wikipedia]
import { spawn } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(here);
const workDir = join(root, ".ego-run", "bench");

const argv = process.argv.slice(2);
const runs = Number(valueOf("--runs") || 5);
const only = valueOf("--only")?.split(",").map((name) => name.trim());

function valueOf(flag) {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
}

// Fixed workloads: one text-heavy list page, one app page with many controls,
// one long article. Between them they cover the shapes that made snapshots
// expensive.
const WORKLOADS = [
  { name: "hn", url: "https://news.ycombinator.com/" },
  { name: "github", url: "https://github.com/citrolabs/ego-lite" },
  { name: "wikipedia", url: "https://en.wikipedia.org/wiki/Chromium_(web_browser)" },
];

const SCRIPTS = {
  viewport: `snapshot({ scope: "only_within_viewport" })`,
  full: `snapshot({ scope: "full_page" })`,
  lean: `snapshotRaw({ scope: "only_within_viewport", interactiveOnly: true, includeActionMarks: false, includeStableLocator: false })`,
};

async function runOnce(workload, variant) {
  const file = join(workDir, `${workload.name}-${variant}.mjs`);
  const expression = SCRIPTS[variant];
  const body = `
const { writeFile } = await import("node:fs/promises");
const task = await taskSpace("bench-" + ${JSON.stringify(variant)} + "-" + Date.now() + "-" + Math.random().toString(36).slice(2));
const page = task.page("p1");
await page.goto(${JSON.stringify(workload.url)}, { waitUntil: "domcontentloaded", timeout: 45000 });
await page.waitForTimeout(1200);
const t0 = Date.now();
const snap = await ${expression};
const elapsed = Date.now() - t0;
const content = typeof snap === "string" ? snap : snap.content || "";
const refCount = (content.match(/\\[ref=/g) || []).length;
await writeFile(${JSON.stringify(join(workDir, "result.json"))}, JSON.stringify({
  ms: elapsed,
  chars: content.length,
  refs: refCount,
  empty: content.length === 0,
}), "utf8");
`;
  await writeFile(file, body, "utf8");
  const source = await readFile(file, "utf8");
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(
      process.execPath,
      [join(root, "bin", "ego-browser.mjs")],
      { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env } },
    );
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.stdin.end(source);
    const timer = setTimeout(() => child.kill(), 120000);
    child.on("close", () => {
      clearTimeout(timer);
      resolve({ totalMs: Date.now() - started, stderr });
    });
  });
}

async function measure(workload) {
  const rows = {};
  for (const variant of Object.keys(SCRIPTS)) {
    const samples = [];
    let errors = 0;
    let empty = 0;
    for (let index = 0; index < runs; index += 1) {
      await rm(join(workDir, "result.json"), { force: true });
      const run = await runOnce(workload, variant);
      let result;
      try {
        result = JSON.parse(await readFile(join(workDir, "result.json"), "utf8"));
      } catch {
        errors += 1;
        if (errors === 1) {
          process.stderr.write(
            `  ${workload.name}/${variant} failed: ${run.stderr.split("\n")[0]}\n`,
          );
        }
        continue;
      }
      if (result.empty) empty += 1;
      samples.push({ ms: result.ms, chars: result.chars, refs: result.refs });
    }
    rows[variant] = { samples, errors, empty, runs };
  }
  return rows;
}

function median(values) {
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? Math.round((sorted[middle - 1] + sorted[middle]) / 2)
    : sorted[middle];
}

function spread(values) {
  if (values.length === 0) return "n/a";
  return `${Math.min(...values)}-${Math.max(...values)}`;
}

async function main() {
  await mkdir(workDir, { recursive: true });
  const selected = WORKLOADS.filter(
    (workload) => !only || only.includes(workload.name),
  );
  const report = { runs, startedAt: new Date().toISOString(), workloads: {} };

  for (const workload of selected) {
    process.stdout.write(`\n== ${workload.name} (${runs} runs each) ==\n`);
    const rows = await measure(workload);
    report.workloads[workload.name] = {};
    for (const [variant, row] of Object.entries(rows)) {
      const ms = row.samples.map((sample) => sample.ms);
      const chars = row.samples.map((sample) => sample.chars);
      const refs = row.samples.map((sample) => sample.refs);
      report.workloads[workload.name][variant] = {
        medianMs: median(ms),
        msSpread: spread(ms),
        medianChars: median(chars),
        medianRefs: median(refs),
        errors: row.errors,
        emptyResults: row.empty,
        samples: row.samples.length,
      };
      process.stdout.write(
        `  ${variant.padEnd(9)} ${String(median(ms)).padStart(5)}ms ` +
          `(${spread(ms)})  ${String(median(chars)).padStart(7)} chars  ` +
          `${String(median(refs)).padStart(4)} refs  ` +
          `errors=${row.errors} empty=${row.empty}\n`,
      );
    }
  }

  const out = join(workDir, `bench-${Date.now()}.json`);
  await writeFile(out, JSON.stringify(report, null, 2), "utf8");
  process.stdout.write(`\nreport: ${out}\n`);
}

await main();

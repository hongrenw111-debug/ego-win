#!/usr/bin/env node
import { main } from "../src/cli.mjs";

function parsePositiveMs(raw, fallback) {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

// The upstream SDK flushes buffered stdout in a beforeExit listener; only exit
// forcefully if leftover user handles keep the loop alive past GRACE_MS.
const WATCHDOG_MS = parsePositiveMs(process.env.EGO_WIN_WATCHDOG_MS, 120000);
const GRACE_MS = parsePositiveMs(process.env.EGO_WIN_EXIT_GRACE_MS, 3000);

const watchdog = setTimeout(() => {
  process.stderr.write(
    `ego-win: the script did not settle within ${WATCHDOG_MS}ms and was abandoned.\n`,
  );
  process.exit(3);
}, WATCHDOG_MS);
watchdog.unref();

main()
  .then((code) => {
    process.exitCode = code ?? 0;
  })
  .catch((error) => {
    const text = error?.userFacing
      ? error.message
      : error?.stack || error?.message || error;
    process.stderr.write(`${text}\n`);
    process.exitCode = error?.userFacing ? 2 : 1;
  })
  .finally(() => {
    clearTimeout(watchdog);
    setTimeout(() => process.exit(process.exitCode ?? 0), GRACE_MS).unref();
  });

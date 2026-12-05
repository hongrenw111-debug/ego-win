import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The vault path is resolved from EGO_WIN_DATA_DIR when the module loads, so
// each test loads its own copy against a temporary data directory. Without that
// these tests would read and write the real vault.
async function withVault(body) {
  const dir = await mkdtemp(join(tmpdir(), "ego-win-vault-"));
  const previous = process.env.EGO_WIN_DATA_DIR;
  process.env.EGO_WIN_DATA_DIR = dir;
  try {
    const module = await import(`../src/secrets.mjs?dir=${encodeURIComponent(dir)}`);
    return await body(module, dir);
  } finally {
    if (previous === undefined) delete process.env.EGO_WIN_DATA_DIR;
    else process.env.EGO_WIN_DATA_DIR = previous;
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

test("a host is normalized to the site, not the path", async () => {
  await withVault(async ({ normalizeHost }) => {
    assert.equal(normalizeHost("https://www.GitHub.com/login?next=1"), "github.com");
    assert.equal(normalizeHost("GitHub.com"), "github.com");
    assert.equal(normalizeHost("http://127.0.0.1:8080/form"), "127.0.0.1");
    assert.throws(() => normalizeHost(""), TypeError);
  });
});

const DPAPI_SKIP = process.platform !== "win32" ? "Windows DPAPI required" : false;

test("a stored password survives a round trip", { skip: DPAPI_SKIP }, async () => {
  await withVault(async ({ setSecret, revealSecret }) => {
    await setSecret({ host: "example.test", username: "me", password: "s3cret with spaces" });
    const entry = await revealSecret("https://www.example.test/login");
    assert.equal(entry.username, "me");
    assert.equal(entry.password, "s3cret with spaces");
  });
});

test("the vault file never holds the password in the clear", { skip: DPAPI_SKIP }, async () => {
  await withVault(async ({ setSecret, secretsFile }) => {
    await setSecret({ host: "example.test", username: "me", password: "plaintext-probe-value" });
    const raw = await readFile(secretsFile(), "utf8");
    assert.doesNotMatch(raw, /plaintext-probe-value/);
    assert.match(raw, /"host": "example.test"/);
  });
});

test("listing never returns a password", { skip: DPAPI_SKIP }, async () => {
  await withVault(async ({ setSecret, listSecrets }) => {
    await setSecret({ host: "example.test", username: "me", password: "hidden-value" });
    const entries = await listSecrets();
    assert.equal(entries.length, 1);
    assert.deepEqual(Object.keys(entries[0]).sort(), ["hasNotes", "host", "updatedAt", "username"]);
    assert.doesNotMatch(JSON.stringify(entries), /hidden-value/);
  });
});

test("storing the same host replaces the entry", { skip: DPAPI_SKIP }, async () => {
  await withVault(async ({ setSecret, listSecrets, revealSecret }) => {
    await setSecret({ host: "example.test", username: "old", password: "first" });
    await setSecret({ host: "www.example.test", username: "new", password: "second" });
    const entries = await listSecrets();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].username, "new");
    assert.equal((await revealSecret("example.test")).password, "second");
  });
});

test("removing reports whether an entry existed", { skip: DPAPI_SKIP }, async () => {
  await withVault(async ({ setSecret, removeSecret, listSecrets }) => {
    await setSecret({ host: "example.test", username: "me", password: "value" });
    assert.equal(await removeSecret("example.test"), true);
    assert.equal(await removeSecret("example.test"), false);
    assert.deepEqual(await listSecrets(), []);
  });
});

test("an unknown host reveals nothing", async () => {
  await withVault(async ({ revealSecret }) => {
    assert.equal(await revealSecret("nobody.test"), null);
  });
});

test("incomplete entries are refused", async () => {
  await withVault(async ({ setSecret }) => {
    await assert.rejects(() => setSecret({ host: "h.test", username: "", password: "x" }), TypeError);
    await assert.rejects(() => setSecret({ host: "h.test", username: "u", password: "" }), TypeError);
  });
});

test("empty or malformed hosts are rejected", async () => {
  const { normalizeHost } = await import("../src/secrets.mjs");
  for (const bad of ["www.", "://", "https://www./login", "not a host", ".", ".."]) {
    assert.throws(() => normalizeHost(bad), TypeError, `expected TypeError for ${bad}`);
  }
});

test("secretsFile reflects EGO_WIN_DATA_DIR dynamically without re-import", async () => {
  const { secretsFile } = await import("../src/secrets.mjs");
  const prev = process.env.EGO_WIN_DATA_DIR;
  try {
    process.env.EGO_WIN_DATA_DIR = join(tmpdir(), "ego-win-dyn-a");
    assert.equal(secretsFile(), join(tmpdir(), "ego-win-dyn-a", "secrets", "vault.json"));
    process.env.EGO_WIN_DATA_DIR = join(tmpdir(), "ego-win-dyn-b");
    assert.equal(secretsFile(), join(tmpdir(), "ego-win-dyn-b", "secrets", "vault.json"));
  } finally {
    if (prev === undefined) delete process.env.EGO_WIN_DATA_DIR;
    else process.env.EGO_WIN_DATA_DIR = prev;
  }
});

test(
  "UTF-8 passwords survive DPAPI round trip and concurrent writes keep all entries",
  { skip: DPAPI_SKIP },
  async () => {
  await withVault(async ({ setSecret, revealSecret, listSecrets }) => {
    const unicode = "密码-pässwörd-日本語";
    await Promise.all([
      setSecret({ host: "alpha.test", username: "a", password: unicode }),
      setSecret({ host: "beta.test", username: "b", password: "pw-beta" }),
      setSecret({ host: "gamma.test", username: "c", password: "pw-gamma" }),
    ]);
    const hosts = (await listSecrets()).map((entry) => entry.host);
    assert.deepEqual(hosts, ["alpha.test", "beta.test", "gamma.test"]);
    assert.equal((await revealSecret("alpha.test")).password, unicode);
    assert.equal((await revealSecret("beta.test")).password, "pw-beta");
    assert.equal((await revealSecret("gamma.test")).password, "pw-gamma");
  });
});

test("normalizeHost keeps www.com, strips single trailing dot, and rejects bad schemes or consecutive dots", async () => {
  const { normalizeHost } = await import("../src/secrets.mjs");
  assert.equal(normalizeHost("www.com"), "www.com");
  assert.equal(normalizeHost("https://www.com/login"), "www.com");
  assert.equal(normalizeHost("example.com."), "example.com");
  assert.equal(normalizeHost("https://www.example.com./login"), "example.com");
  assert.equal(normalizeHost("www.sub.example.com"), "sub.example.com");

  for (const bad of [
    "example.com..",
    "example..com",
    "www..",
    "javascript://example.com/%0aalert(1)",
    "ftp://example.com/file",
    "file:///etc/passwd",
    "ws://example.com",
  ]) {
    assert.throws(() => normalizeHost(bad), TypeError, `expected TypeError for ${bad}`);
  }
});

test("stale-lock contention preserves every concurrent secret removal across 15 trials", async () => {
  await withVault(async ({ listSecrets, removeSecret, secretsFile }) => {
    const { mkdir, utimes, writeFile } = await import("node:fs/promises");
    const { dirname } = await import("node:path");
    const file = secretsFile();
    await mkdir(dirname(file), { recursive: true });
    const entries = [];
    for (let i = 0; i < 30; i += 1) {
      entries.push({
        host: `host-${i}.test`,
        username: `user-${i}`,
        protected: "01000000",
        updatedAt: new Date().toISOString(),
      });
    }
    await writeFile(file, JSON.stringify({ version: 1, entries }, null, 2), "utf8");

    const lockPath = `${file}.lock`;
    const past = new Date(Date.now() - 60_000);
    for (let trial = 0; trial < 15; trial += 1) {
      await writeFile(lockPath, `stale-${trial}`, "utf8");
      await utimes(lockPath, past, past);
      const [removedA, removedB] = await Promise.all([
        removeSecret(`host-${trial * 2}.test`),
        removeSecret(`host-${trial * 2 + 1}.test`),
      ]);
      assert.equal(removedA, true);
      assert.equal(removedB, true);
    }
    assert.deepEqual(await listSecrets(), []);
  });
});

test("normalizeHost rejects credentials, non-http schemes without //, and bare integer hosts", async () => {
  const { normalizeHost } = await import("../src/secrets.mjs");
  assert.equal(normalizeHost("localhost"), "localhost");
  assert.equal(normalizeHost("http://localhost:3000/login"), "localhost");
  assert.equal(normalizeHost("[::1]"), "[::1]");
  assert.equal(normalizeHost("http://[::1]:8080/login"), "[::1]");
  assert.equal(normalizeHost("example.com:8443"), "example.com");

  for (const bad of [
    "user@example.com",
    "user:pass@example.com",
    "https://user:pass@example.com/login",
    "https://@example.com",
    "mailto:user@example.com",
    "javascript:alert(1)",
    "data:text/html,hi",
    "about:blank",
    "12345",
    "https://12345/login",
    "2130706433",
    "0x7f000001",
    "notahost",
  ]) {
    assert.throws(() => normalizeHost(bad), TypeError, `expected TypeError for ${bad}`);
  }
});

test("atomicWriteFile survives 6 concurrent readers x 40 concurrent vault mutations with 0 EPERM", async () => {
  await withVault(async ({ listSecrets, removeSecret, secretsFile }) => {
    const { mkdir, writeFile } = await import("node:fs/promises");
    const { dirname } = await import("node:path");
    const file = secretsFile();
    await mkdir(dirname(file), { recursive: true });
    const entries = [];
    for (let i = 0; i < 40; i += 1) {
      entries.push({
        host: `stress-${i}.test`,
        username: `user-${i}`,
        protected: "01000000",
        updatedAt: new Date().toISOString(),
      });
    }
    await writeFile(file, JSON.stringify({ version: 1, entries }, null, 2), "utf8");

    let stopReading = false;
    let readCycles = 0;
    const readers = Array.from({ length: 6 }, async () => {
      while (!stopReading) {
        await listSecrets();
        readCycles += 1;
      }
    });

    try {
      const results = await Promise.all(
        Array.from({ length: 40 }, (_, i) => removeSecret(`stress-${i}.test`)),
      );
      assert.equal(results.filter(Boolean).length, 40);
    } finally {
      stopReading = true;
      await Promise.all(readers);
    }

    assert.ok(readCycles > 0);
    assert.deepEqual(await listSecrets(), []);
  });
});

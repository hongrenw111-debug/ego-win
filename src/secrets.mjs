import { spawn } from "node:child_process";
import { join } from "node:path";

import { acquireFileLock, atomicWriteFile, readFileAtomic } from "./file-lock.mjs";
import { secretsFile as resolveSecretsFile } from "./paths.mjs";

const POWERSHELL = join(
  process.env.SystemRoot || "C:\\Windows",
  "System32",
  "WindowsPowerShell",
  "v1.0",
  "powershell.exe",
);

const UTF8_PREAMBLE = `
$ErrorActionPreference = 'Stop'
$utf8 = [System.Text.UTF8Encoding]::new($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
$OutputEncoding = $utf8
`;

const PROTECT = `${UTF8_PREAMBLE}
$plain = [Console]::In.ReadToEnd()
$secure = ConvertTo-SecureString -String $plain -AsPlainText -Force
[Console]::Out.Write((ConvertFrom-SecureString -SecureString $secure))
`;

const UNPROTECT = `${UTF8_PREAMBLE}
$cipher = [Console]::In.ReadToEnd()
$secure = ConvertTo-SecureString -String $cipher
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try { [Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
`;

function cleanPowerShellEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.toLowerCase() === "psmodulepath") continue;
    env[k] = v;
  }
  return env;
}

function runPowerShell(script, input) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      POWERSHELL,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encode(script)],
      { windowsHide: true, env: cleanPowerShellEnv() },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(stderr.trim() || `powershell exited ${code}`));
    });
    child.stdin.end(input, "utf8");
  });
}

function encode(script) {
  return Buffer.from(script, "utf16le").toString("base64");
}

export function protect(plaintext) {
  return runPowerShell(PROTECT, plaintext);
}

export function unprotect(ciphertext) {
  return runPowerShell(UNPROTECT, ciphertext);
}

export function normalizeHost(host) {
  if (typeof host !== "string" || host.trim().length === 0) {
    throw new TypeError("host must be a non-empty string");
  }
  const value = host.trim().toLowerCase();
  if (value.includes("@")) {
    throw new TypeError(`invalid host: ${host}`);
  }
  const hasScheme = value.includes("://");
  const afterScheme = hasScheme ? value.slice(value.indexOf("://") + 3) : value;
  const authority = afterScheme.split(/[/?#\\]/, 1)[0];
  if (!authority) {
    throw new TypeError(`invalid host: ${host}`);
  }
  let rawHostToken;
  if (authority.startsWith("[")) {
    const match = authority.match(/^(\[[0-9a-f:.]+\])(?::\d+)?$/);
    if (!match) throw new TypeError(`invalid host: ${host}`);
    rawHostToken = match[1];
  } else if (authority.includes(":")) {
    const match = authority.match(/^([^:]+):(\d+)$/);
    if (!match) throw new TypeError(`invalid host: ${host}`);
    rawHostToken = match[1];
  } else {
    rawHostToken = authority;
  }
  const isIpv6 = rawHostToken.startsWith("[") && rawHostToken.endsWith("]");
  if (!isIpv6 && rawHostToken !== "localhost" && !rawHostToken.includes(".")) {
    throw new TypeError(`invalid host: ${host}`);
  }
  let url;
  try {
    url = new URL(hasScheme ? value : `https://${value}`);
  } catch {
    throw new TypeError(`invalid host: ${host}`);
  }
  if (hasScheme && url.protocol !== "http:" && url.protocol !== "https:") {
    throw new TypeError(`invalid host: ${host}`);
  }
  if (url.username || url.password) {
    throw new TypeError(`invalid host: ${host}`);
  }
  const rawHostname = url.hostname;
  if (!rawHostname || /^\.|\.\./.test(rawHostname)) {
    throw new TypeError(`invalid host: ${host}`);
  }
  const stripped = rawHostname.replace(/\.+$/, "");
  if (!stripped || (rawHostname.endsWith(".") && !stripped.includes("."))) {
    throw new TypeError(`invalid host: ${host}`);
  }
  const normalized = stripped.replace(/^www\.(?=[^.]+\.)/, "");
  if (!normalized || !/^[a-z0-9.\-:\[\]]+$/.test(normalized) || /^\.|\.\./.test(normalized)) {
    throw new TypeError(`invalid host: ${host}`);
  }
  return normalized;
}

async function acquireLock(file) {
  return acquireFileLock(file);
}

async function readVault(file = secretsFile()) {
  try {
    const doc = JSON.parse(await readFileAtomic(file, "utf8"));
    if (doc && typeof doc === "object" && Array.isArray(doc.entries)) return doc;
  } catch {}
  return { version: 1, entries: [] };
}

async function writeVault(file, vault) {
  await atomicWriteFile(file, JSON.stringify(vault, null, 2), { encoding: "utf8", mode: 0o600 });
}

export async function listSecrets() {
  const vault = await readVault();
  return vault.entries.map((entry) => ({
    host: entry.host,
    username: entry.username,
    updatedAt: entry.updatedAt,
    hasNotes: Boolean(entry.notes),
  }));
}

export async function setSecret({ host, username, password, notes }) {
  const normalized = normalizeHost(host);
  if (typeof username !== "string" || username.length === 0) {
    throw new TypeError("username must be a non-empty string");
  }
  if (typeof password !== "string" || password.length === 0) {
    throw new TypeError("password must be a non-empty string");
  }
  const encrypted = await protect(password);
  const file = secretsFile();
  const release = await acquireLock(file);
  try {
    const vault = await readVault(file);
    const entry = {
      host: normalized,
      username,
      protected: encrypted,
      updatedAt: new Date().toISOString(),
    };
    if (notes) entry.notes = notes;
    vault.entries = vault.entries.filter((candidate) => candidate.host !== normalized);
    vault.entries.push(entry);
    vault.entries.sort((left, right) => left.host.localeCompare(right.host));
    await writeVault(file, vault);
  } finally {
    await release();
  }
  return { host: normalized, username };
}

export async function removeSecret(host) {
  const normalized = normalizeHost(host);
  const file = secretsFile();
  const release = await acquireLock(file);
  try {
    const vault = await readVault(file);
    const before = vault.entries.length;
    vault.entries = vault.entries.filter((entry) => entry.host !== normalized);
    if (vault.entries.length === before) return false;
    await writeVault(file, vault);
    return true;
  } finally {
    await release();
  }
}

export async function revealSecret(host) {
  const normalized = normalizeHost(host);
  const vault = await readVault();
  const entry = vault.entries.find((candidate) => candidate.host === normalized);
  if (!entry) return null;
  return {
    host: entry.host,
    username: entry.username,
    password: await unprotect(entry.protected),
    notes: entry.notes,
  };
}

export function secretsFile() {
  return resolveSecretsFile();
}

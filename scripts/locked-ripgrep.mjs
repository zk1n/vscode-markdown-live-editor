import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { gunzipSync } from "node:zlib";

export const ripgrepTargets = Object.freeze({
  "win32-x64": "win32-x64",
  "win32-arm64": "win32-arm64",
  "darwin-x64": "darwin-x64",
  "darwin-arm64": "darwin-arm64",
  "linux-x64": "linux-x64",
  "linux-arm64": "linux-arm64",
  "alpine-x64": "linux-x64",
  "alpine-arm64": "linux-arm64",
});

const MAX_TARBALL = 10 * 1024 * 1024;
const MAX_TAR = 24 * 1024 * 1024;

/** Extract only exact, regular archive members into memory; never extract paths to disk. */
function selectedFiles(tar, expected) {
  const files = new Map();
  for (let start = 0; start + 512 <= tar.length;) {
    if (tar[start] === 0) break;
    const name = tar
      .subarray(start, start + 100)
      .toString("utf8")
      .split("\0", 1)[0];
    const rawSize = tar
      .subarray(start + 124, start + 136)
      .toString("ascii")
      .replace(/\0/gu, "")
      .trim();
    if (!/^[0-7]+$/u.test(rawSize)) throw new Error("Invalid ripgrep archive size.");
    const size = Number.parseInt(rawSize, 8);
    const data = start + 512;
    if (data + size > tar.length || !Number.isSafeInteger(size))
      throw new Error("Truncated ripgrep archive.");
    if (expected.has(name)) {
      if (files.has(name) || ![0, 48].includes(tar[start + 156]))
        throw new Error("Duplicate or non-regular ripgrep archive member: " + name);
      files.set(name, tar.subarray(data, data + size));
    }
    start = data + Math.ceil(size / 512) * 512;
  }
  if (files.size !== expected.size)
    throw new Error("The ripgrep archive is missing expected files.");
  return files;
}

/** Only the name, resolved URL and checksum from the committed lockfile are allowed. */
export async function getLockedRipgrep(repositoryRoot, target) {
  const npmTarget = Object.hasOwn(ripgrepTargets, target) ? ripgrepTargets[target] : undefined;
  if (!npmTarget) throw new Error("Unsupported ripgrep target.");
  const packageName = "@vscode/ripgrep-" + npmTarget;
  const lock = JSON.parse(await readFile(path.join(repositoryRoot, "package-lock.json"), "utf8"));
  const release = lock.packages["node_modules/" + packageName];
  const base = "https://registry.npmjs.org/" + packageName + "/-/ripgrep-" + npmTarget + "-";
  if (
    !release?.resolved?.startsWith(base) ||
    !/^\d+\.\d+\.\d+\.tgz$/u.test(release.resolved.slice(base.length)) ||
    !/^sha512-[A-Za-z0-9+/=]+$/u.test(release.integrity)
  )
    throw new Error("Invalid ripgrep lockfile entry for " + packageName);
  const response = await fetch(release.resolved, {
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok || !response.body) throw new Error("Could not retrieve locked ripgrep package.");
  const reader = response.body.getReader();
  let received = 0;
  const chunks = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > MAX_TARBALL) throw new Error("ripgrep tarball exceeds size limit.");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const blob = Buffer.concat(chunks, received);
  const expectedHash = Buffer.from(release.integrity.slice(7), "base64");
  const actualHash = createHash("sha512").update(blob).digest();
  if (expectedHash.length !== actualHash.length || !timingSafeEqual(expectedHash, actualHash))
    throw new Error("Integrity mismatch for " + packageName);
  const binary = target.startsWith("win32-") ? "rg.exe" : "rg";
  const entry = "package/bin/" + binary;
  const matches = selectedFiles(
    gunzipSync(blob, { maxOutputLength: MAX_TAR }),
    new Set([entry, "package/LICENSE"]),
  );
  const executable = matches.get(entry);
  const license = matches.get("package/LICENSE");
  if (target.startsWith("alpine-") && !isMuslStaticElf(executable))
    throw new Error("The locked ripgrep binary is not suitable for Alpine.");
  return [
    { target: "dist/search-bin/" + binary, data: executable, mode: 0o755 },
    { target: "dist/search-bin/ripgrep-LICENSE", data: license, mode: 0o644 },
  ];
}

/** For Alpine we require a static 64-bit Linux ELF (no PT_INTERP program header). */
function isMuslStaticElf(file) {
  if (file.length < 64 || file.readUInt32BE(0) !== 0x7f454c46 || file[4] !== 2 || file[5] !== 1)
    return false;
  const offset = Number(file.readBigUInt64LE(32));
  const width = file.readUInt16LE(54);
  const count = file.readUInt16LE(56);
  if (offset < 64 || width < 56 || count === 0 || offset + width * count > file.length)
    return false;
  for (let i = 0; i < count; i++) if (file.readUInt32LE(offset + i * width) === 3) return false;
  return true;
}

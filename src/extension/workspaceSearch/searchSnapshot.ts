import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { realpathSync, statSync, type BigIntStats } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";

export function sourceFingerprint(text: string): string {
  return createHash("sha256").update(text.replace(/\r\n?/gu, "\n"), "utf16le").digest("hex");
}

export interface PhysicalSearchSource {
  readonly path: string;
  readonly identity: string;
}

export function physicalIdentity(path: string, info: BigIntStats): string {
  return info.ino === 0n ? path : `${String(info.dev)}:${String(info.ino)}`;
}

export async function physicalSearchSource(
  path: string,
): Promise<PhysicalSearchSource | undefined> {
  const real = await realpath(path);
  const info = await stat(real, { bigint: true });
  return info.isFile() ? { path: real, identity: physicalIdentity(real, info) } : undefined;
}

export function physicalSearchSourceNow(
  path: string,
  strict = false,
): PhysicalSearchSource | undefined {
  try {
    const real = realpathSync.native(path);
    const info = statSync(real, { bigint: true });
    return info.isFile() ? { path: real, identity: physicalIdentity(real, info) } : undefined;
  } catch (error) {
    if (strict && !(error instanceof Error && "code" in error && error.code === "ENOENT"))
      throw error;
    return undefined;
  }
}

export function insideRoot(root: string, file: string): boolean {
  const name = relative(root, file);
  return name !== "" && name !== ".." && !name.startsWith(".." + sep) && !isAbsolute(name);
}

/** Default automatic searches follow links only within the trusted workspace roots. */
export async function resolveWorkspaceFile(
  filename: string,
  realRoots: readonly string[],
): Promise<string | undefined> {
  const physical = await realpath(filename);
  return realRoots.some((root) => insideRoot(root, physical)) ? physical : undefined;
}

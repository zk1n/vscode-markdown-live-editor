import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";

export function sourceFingerprint(text: string): string {
  return createHash("sha256").update(text.replace(/\r\n?/gu, "\n"), "utf16le").digest("hex");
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

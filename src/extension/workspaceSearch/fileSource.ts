import * as vscode from "vscode";
import { open, stat } from "node:fs/promises";
import { constants } from "node:fs";

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_OPEN_CODE_UNITS = 5_000_000;

export function boundedDocumentText(document: vscode.TextDocument): string | undefined {
  const end = document.lineAt(document.lineCount - 1).range.end;
  return document.offsetAt(end) > MAX_OPEN_CODE_UNITS ? undefined : document.getText();
}

export type SearchSource =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "skip"; readonly reason: "binary" | "limit" | "unsupported" };

export async function readSearchSource(
  uri: vscode.Uri,
  openDocuments: ReadonlyMap<string, vscode.TextDocument>,
  signal: AbortSignal,
  physicalPath?: string,
): Promise<SearchSource> {
  const document = openDocuments.get(uri.toString());
  if (document !== undefined && !document.isClosed) {
    const text = boundedDocumentText(document);
    return text === undefined ? { kind: "skip", reason: "limit" } : { kind: "text", text };
  }
  if (uri.scheme !== "file") return { kind: "skip", reason: "unsupported" };
  signal.throwIfAborted();
  // Do not read devices or named pipes, including behind an opted-in symlink.
  const filename = physicalPath ?? uri.fsPath;
  const info = await stat(filename);
  if (!info.isFile()) return { kind: "skip", reason: "unsupported" };
  if (info.size > MAX_FILE_BYTES) return { kind: "skip", reason: "limit" };
  const handle = await open(filename, constants.O_RDONLY | constants.O_NONBLOCK);
  let bytes: Buffer;
  try {
    const current = await handle.stat();
    if (!current.isFile()) return { kind: "skip", reason: "unsupported" };
    if (current.size > MAX_FILE_BYTES) return { kind: "skip", reason: "limit" };
    const buffer = Buffer.alloc(current.size + 1);
    let length = 0;
    while (length < buffer.length) {
      signal.throwIfAborted();
      const next = await handle.read(buffer, length, buffer.length - length, length);
      if (next.bytesRead === 0) break;
      length += next.bytesRead;
    }
    // A changing file can otherwise yield a false positive from a partial read.
    if (length !== current.size) return { kind: "skip", reason: "unsupported" };
    bytes = buffer.subarray(0, length);
  } finally {
    await handle.close();
  }
  signal.throwIfAborted();
  const text = await vscode.workspace.decode(bytes, { uri });
  signal.throwIfAborted();
  return text.includes("\0") ? { kind: "skip", reason: "binary" } : { kind: "text", text };
}

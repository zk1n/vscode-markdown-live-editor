import * as vscode from "vscode";
import { posix, relative, sep } from "node:path";
import { realpath } from "node:fs/promises";
import {
  insideRoot,
  physicalSearchSource,
  resolveWorkspaceFile,
  sourceFingerprint,
  type PhysicalSearchSource,
} from "./searchSnapshot.js";
import { createPathFilter, type SearchFilters } from "./pathFilters.js";
import { findCandidates, type CandidateScope } from "./candidates.js";
import { readSearchSource } from "./fileSource.js";
import { WorkspaceMatcher } from "./matcher.js";
import {
  MAX_WORKSPACE_RESULTS,
  type SearchOptions,
  type WorkspaceSearchHit,
} from "../../core/search/searchPlan.js";

export interface WorkspaceQuery extends Omit<SearchOptions, "replace">, SearchFilters {
  readonly useIgnore: boolean;
  readonly openOnly: boolean;
}

export interface SearchFileResult {
  readonly uri: vscode.Uri;
  readonly label: string;
  readonly hits: readonly WorkspaceSearchHit[];
  readonly fingerprint: string;
  readonly realRoots: readonly string[];
  readonly physicalSource: PhysicalSearchSource | undefined;
}

export interface WorkspaceSearchEnd {
  readonly count: number;
  readonly truncated: boolean;
  readonly skipped: number;
  readonly invalid: boolean;
}

const LIVE_EDITOR = "vscodeMarkdownLiveEditor.editor";

function openTextTabs(): vscode.Uri[] {
  return vscode.window.tabGroups.all.flatMap((group) =>
    group.tabs.flatMap(({ input }) =>
      input instanceof vscode.TabInputText ||
      (input instanceof vscode.TabInputCustom && input.viewType === LIVE_EDITOR)
        ? [input.uri]
        : [],
    ),
  );
}

function configuredExcludes(folder: vscode.WorkspaceFolder): string[] {
  const value = (section: string): Record<string, boolean | object> =>
    vscode.workspace.getConfiguration(section, folder.uri).get("exclude") ?? {};
  // The search configuration can expressly re-include a files.exclude entry.
  const excludes = { ...value("files"), ...value("search") };
  return Object.entries(excludes).flatMap(([pattern, enabled]) =>
    enabled === true ? ["!" + pattern, "!" + pattern.replace(/\/$/u, "") + "/**"] : [],
  );
}

function candidateScope(folder: vscode.WorkspaceFolder, useIgnore: boolean): CandidateScope {
  const settings = vscode.workspace.getConfiguration("search", folder.uri);
  return {
    cwd: folder.uri.fsPath,
    follow: settings.get("followSymlinks", true),
    useIgnore: useIgnore && settings.get("useIgnoreFiles", true),
    useGlobalIgnore: settings.get("useGlobalIgnoreFiles", false),
    useParentIgnore: settings.get("useParentIgnoreFiles", false),
    globs: useIgnore ? configuredExcludes(folder) : [],
  };
}

async function* workspaceCandidates(
  query: WorkspaceQuery,
  binary: string,
  signal: AbortSignal,
): AsyncGenerator<vscode.Uri> {
  if (query.openOnly) {
    yield* openTextTabs();
    return;
  }
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    if (folder.uri.scheme !== "file") continue;
    const scope = candidateScope(folder, query.useIgnore);
    for await (const file of findCandidates(binary, scope, signal)) yield vscode.Uri.file(file);
  }
}

export async function searchWorkspace(
  binary: string,
  workerPath: string,
  query: WorkspaceQuery,
  signal: AbortSignal,
  onFile: (result: SearchFileResult) => void,
): Promise<WorkspaceSearchEnd> {
  const matcher = new WorkspaceMatcher(workerPath);
  const seen = new Set<string>();
  const acceptsPath = createPathFilter(query);
  let count = 0;
  let skipped = 0;
  let truncated = false;
  try {
    const validation = await matcher.match({ source: "", options: query, limit: 1 }, signal);
    if (validation.error === "invalid") return { count, skipped, truncated, invalid: true };
    if (validation.error !== undefined) throw new Error("Search worker unavailable");
    const realRoots: string[] = [];
    if (!query.openOnly) {
      for (const folder of vscode.workspace.workspaceFolders ?? []) {
        if (folder.uri.scheme !== "file") continue;
        try {
          realRoots.push(await realpath(folder.uri.fsPath));
        } catch {
          // An inaccessible root must not cause an out-of-scope read.
        }
      }
    }
    for await (const uri of workspaceCandidates(query, binary, signal)) {
      signal.throwIfAborted();
      const folder = vscode.workspace.getWorkspaceFolder(uri);
      const name =
        folder && uri.scheme === "file"
          ? relative(folder.uri.fsPath, uri.fsPath).split(sep).join("/")
          : posix.basename(uri.path);
      const rootName =
        (vscode.workspace.workspaceFolders?.length ?? 0) > 1 ? folder?.name : undefined;
      if (!acceptsPath(name, rootName)) continue;
      const key = uri.toString();
      if (seen.has(key)) continue;
      seen.add(key);
      // Take a fresh snapshot so a newly opened or closed dirty buffer is not ignored.
      const documents = new Map(
        vscode.workspace.textDocuments.map((doc) => [doc.uri.toString(), doc]),
      );
      let source;
      let physicalSource: PhysicalSearchSource | undefined;
      try {
        const physical = query.openOnly
          ? undefined
          : await resolveWorkspaceFile(uri.fsPath, realRoots);
        if (!query.openOnly && physical === undefined) continue;
        if (uri.scheme === "file")
          physicalSource = await physicalSearchSource(physical ?? uri.fsPath).catch(
            () => undefined,
          );
        if (
          !query.openOnly &&
          physicalSource !== undefined &&
          !realRoots.some((root) => insideRoot(root, physicalSource?.path ?? ""))
        ) {
          skipped++;
          continue;
        }
        source = await readSearchSource(uri, documents, signal, physicalSource?.path ?? physical);
      } catch {
        signal.throwIfAborted();
        skipped++;
        continue;
      }
      if (source.kind === "skip") {
        if (source.reason !== "binary") skipped++;
        continue;
      }
      const remaining = MAX_WORKSPACE_RESULTS - count;
      const result = await matcher.match(
        { source: source.text, options: query, limit: Math.max(1, remaining) },
        signal,
      );
      signal.throwIfAborted();
      if (result.error !== undefined) {
        skipped++;
        continue;
      }
      const hits = result.hits.slice(0, remaining);
      if (hits.length > 0) {
        count += hits.length;
        onFile({
          uri,
          label: vscode.workspace.asRelativePath(uri, true),
          hits,
          fingerprint: sourceFingerprint(source.text),
          realRoots,
          physicalSource,
        });
      }
      if (result.truncated || result.hits.length > remaining) {
        truncated = true;
        break;
      }
    }
    return { count, skipped, truncated, invalid: false };
  } finally {
    matcher.dispose();
  }
}

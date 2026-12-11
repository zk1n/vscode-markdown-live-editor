import * as vscode from "vscode";
import { dirname, posix, relative, sep } from "node:path";
import { readdir, realpath } from "node:fs/promises";
import {
  insideRoot,
  physicalSearchSource,
  sourceFingerprint,
  type PhysicalSearchSource,
} from "./searchSnapshot.js";
import {
  conditionalExcludeSiblings,
  configuredExcludes,
  type ConfiguredExcludes,
} from "./configuredExcludes.js";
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
  readonly externalFollowFolder?: string;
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

function workspaceExcludes(folder: vscode.WorkspaceFolder): ConfiguredExcludes {
  const value = (section: string): Record<string, unknown> =>
    vscode.workspace.getConfiguration(section, folder.uri).get("exclude") ?? {};
  return configuredExcludes(value("files"), value("search"));
}

function followsWorkspaceLinks(folder: vscode.WorkspaceFolder): boolean {
  return vscode.workspace.getConfiguration("search", folder.uri).get("followSymlinks", true);
}

export function externalLinkStillAllowed(file: SearchFileResult): boolean {
  const folder = vscode.workspace.workspaceFolders?.find(
    ({ uri }) => uri.toString() === file.externalFollowFolder,
  );
  return (
    vscode.workspace.isTrusted &&
    folder?.uri.scheme === "file" &&
    file.uri.scheme === "file" &&
    insideRoot(folder.uri.fsPath, file.uri.fsPath) &&
    followsWorkspaceLinks(folder)
  );
}

export async function resolveSearchResultFile(file: SearchFileResult): Promise<string | undefined> {
  const external = file.externalFollowFolder !== undefined;
  if (external && !externalLinkStillAllowed(file)) return undefined;
  const expected = file.physicalSource;
  if (expected === undefined) return undefined;
  const actual = await physicalSearchSource(file.uri.fsPath);
  if (actual?.path !== expected.path || actual.identity !== expected.identity) return undefined;
  if (
    external
      ? !externalLinkStillAllowed(file)
      : !file.realRoots.some((root) => insideRoot(root, actual.path))
  )
    return undefined;
  return actual.path;
}

interface SearchCandidate {
  readonly uri: vscode.Uri;
  readonly folder?: vscode.WorkspaceFolder;
  readonly follow?: boolean;
  readonly conditional?: ConfiguredExcludes["conditional"];
}

function candidateScope(
  folder: vscode.WorkspaceFolder,
  useIgnore: boolean,
  globs: readonly string[],
): CandidateScope {
  const settings = vscode.workspace.getConfiguration("search", folder.uri);
  return {
    cwd: folder.uri.fsPath,
    follow: followsWorkspaceLinks(folder),
    useIgnore: useIgnore && settings.get("useIgnoreFiles", true),
    useGlobalIgnore: settings.get("useGlobalIgnoreFiles", false),
    useParentIgnore: settings.get("useParentIgnoreFiles", false),
    globs,
  };
}

async function* workspaceCandidates(
  query: WorkspaceQuery,
  binary: string,
  signal: AbortSignal,
): AsyncGenerator<SearchCandidate> {
  if (query.openOnly) {
    for (const uri of openTextTabs()) yield { uri };
    return;
  }
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    if (folder.uri.scheme !== "file") continue;
    const excludes = query.useIgnore ? workspaceExcludes(folder) : undefined;
    const scope = candidateScope(folder, query.useIgnore, excludes?.globs ?? []);
    for await (const file of findCandidates(binary, scope, signal))
      yield {
        uri: vscode.Uri.file(file),
        folder,
        follow: scope.follow,
        conditional: excludes?.conditional ?? [],
      };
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
    const siblingDirectories = new Map<string, ReadonlySet<string>>();
    for await (const candidate of workspaceCandidates(query, binary, signal)) {
      const { uri } = candidate;
      signal.throwIfAborted();
      const folder = candidate.folder ?? vscode.workspace.getWorkspaceFolder(uri);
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
      let externalFollowFolder: string | undefined;
      try {
        if (uri.scheme === "file")
          physicalSource = await physicalSearchSource(uri.fsPath).catch(() => undefined);
        if (!query.openOnly) {
          if (physicalSource === undefined || folder === undefined) {
            skipped++;
            continue;
          }
          const physicalPath = physicalSource.path;
          if (!realRoots.some((root) => insideRoot(root, physicalPath))) {
            if (
              !vscode.workspace.isTrusted ||
              candidate.follow !== true ||
              !insideRoot(folder.uri.fsPath, uri.fsPath) ||
              !followsWorkspaceLinks(folder)
            ) {
              skipped++;
              continue;
            }
            externalFollowFolder = folder.uri.toString();
          }
          const siblings = conditionalExcludeSiblings(name, candidate.conditional ?? []);
          if (siblings.length > 0) {
            const parent = await realpath(dirname(uri.fsPath));
            if (
              externalFollowFolder === undefined &&
              !realRoots.some((root) => root === parent || insideRoot(root, parent))
            )
              continue;
            let entries = siblingDirectories.get(parent);
            if (entries === undefined) {
              entries = new Set(await readdir(parent));
              if (siblingDirectories.size >= 32) {
                const oldest = siblingDirectories.keys().next();
                if (!oldest.done) siblingDirectories.delete(oldest.value);
              }
            } else siblingDirectories.delete(parent);
            siblingDirectories.set(parent, entries);
            const names = entries;
            if (siblings.some((sibling) => names.has(sibling))) continue;
          }
        }
        if (
          externalFollowFolder !== undefined &&
          (!vscode.workspace.isTrusted || folder === undefined || !followsWorkspaceLinks(folder))
        )
          continue;
        source = await readSearchSource(uri, documents, signal, physicalSource?.path);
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
          ...(externalFollowFolder === undefined ? {} : { externalFollowFolder }),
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

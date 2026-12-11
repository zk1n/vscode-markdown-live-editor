import * as vscode from "vscode";
import { realpathSync, statSync, type BigIntStats } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { boundedDocumentText, readSearchSource } from "./fileSource.js";
import { WorkspaceMatcher } from "./matcher.js";
import { physicalIdentity, physicalSearchSourceNow, sourceFingerprint } from "./searchSnapshot.js";
import {
  externalLinkStillAllowed,
  resolveSearchResultFile,
  type SearchFileResult,
  type WorkspaceQuery,
} from "./searchWorkspace.js";
import type { WorkspaceSearchHit } from "../../core/search/searchPlan.js";
import type { ReplacementLease } from "../editor/WorkspaceReplacementLease.js";

interface ReplacementTarget {
  readonly file: SearchFileResult;
  readonly hits: readonly WorkspaceSearchHit[];
}

interface PlannedFile {
  readonly document: vscode.TextDocument;
  readonly version: number;
  readonly before: string;
  readonly after: string;
  readonly edits: readonly vscode.TextEdit[];
  readonly guarded: () => boolean;
  readonly fileStillCurrent: () => boolean;
  readonly requiresLease: boolean;
  readonly physicalIdentity: string;
}

export interface WorkspaceReplaceResult {
  readonly applied: number;
  readonly skipped: number;
  readonly liveUnavailable?: number;
  readonly outcome: "ok" | "rejected" | "uncertain";
}

const MAX_BATCH_CODE_UNITS = 12_000_000;
const LIVE_VIEW = "vscodeMarkdownLiveEditor.editor";
const normalizeEol = (text: string): string => text.replace(/\r\n?/gu, "\n");

const trustedWorkspace = (): boolean => vscode.workspace.isTrusted;

function liveUris(): string[] {
  return vscode.window.tabGroups.all.flatMap((group) =>
    group.tabs.flatMap(({ input }) =>
      input instanceof vscode.TabInputCustom && input.viewType === LIVE_VIEW
        ? [input.uri.toString()]
        : [],
    ),
  );
}

async function identityOf(path: string): Promise<string | undefined> {
  const info = await stat(path, { bigint: true });
  if (!info.isFile()) return undefined;
  return physicalIdentity(path, info);
}

function diskStamp(info: BigIntStats): string {
  return `${String(info.size)}:${String(info.mtimeNs)}:${String(info.ctimeNs)}`;
}

/**
 * Plans exact observed matches, then applies one text-only WorkspaceEdit. Does
 * not call Save. A Live document is eligible only while every controller
 * has acknowledged the current version and is holding an input lease.
 */
export async function replaceWorkspaceMatches(
  worker: string,
  targets: readonly ReplacementTarget[],
  query: WorkspaceQuery,
  replacement: string,
  preserveCase: boolean,
  signal: AbortSignal,
  lock?: (
    document: vscode.TextDocument,
    version: number,
    signal: AbortSignal,
  ) => Promise<ReplacementLease | undefined>,
  controllerUris: () => readonly string[] = () => [],
): Promise<WorkspaceReplaceResult> {
  const matcher = new WorkspaceMatcher(worker);
  const edits = new Map<string, PlannedFile>();
  const seen = new Set<string>();
  const leases = new Map<string, ReplacementLease>();
  let skipped = 0;
  let liveUnavailable = 0;
  let size = 0;
  const result = (
    outcome: WorkspaceReplaceResult["outcome"],
    applied = 0,
  ): WorkspaceReplaceResult => ({
    outcome,
    applied,
    skipped,
    ...(liveUnavailable ? { liveUnavailable } : {}),
  });
  const physicalPath = (file: SearchFileResult): Promise<string | undefined> =>
    query.openOnly ? realpath(file.uri.fsPath) : resolveSearchResultFile(file);
  try {
    if (!trustedWorkspace()) return result("rejected");
    const activeLive = (): string[] => [...new Set([...liveUris(), ...controllerUris()])].sort();
    const initiallyLive = activeLive();
    const liveAtStart = new Set(initiallyLive);
    const initialLiveIdentity = new Map<string, string>();
    // Refuse the batch if an open Live alias cannot be resolved; otherwise a
    // different URI could edit the same file without observing its pending input.
    const liveIdentities = new Map<string, Set<string>>();
    for (const value of initiallyLive) {
      const uri = vscode.Uri.parse(value);
      if (uri.scheme !== "file") continue;
      const identity = await realpath(uri.fsPath)
        .then(identityOf)
        .catch(() => undefined);
      if (identity === undefined) return result("rejected");
      const aliases = liveIdentities.get(identity) ?? new Set<string>();
      aliases.add(value);
      liveIdentities.set(identity, aliases);
      initialLiveIdentity.set(value, identity);
    }
    for (const { file, hits } of targets) {
      signal.throwIfAborted();
      if (file.uri.scheme !== "file" || hits.length === 0) {
        skipped++;
        continue;
      }
      try {
        const path = await physicalPath(file);
        const identity = path === undefined ? undefined : await identityOf(path);
        if (path === undefined || identity === undefined || seen.has(identity)) {
          skipped++;
          continue;
        }
        // Claim the identity even if subsequently skipped; never apply an
        // alternate URI when the same source could currently be under edit.
        seen.add(identity);
        const aliases = liveIdentities.get(identity);
        const requiresLease = aliases !== undefined || liveAtStart.has(file.uri.toString());
        if (file.physicalSource?.identity !== identity || file.physicalSource.path !== path) {
          skipped++;
          continue;
        }
        if (
          requiresLease &&
          (lock === undefined || aliases?.size !== 1 || !aliases.has(file.uri.toString()))
        ) {
          skipped++;
          continue;
        }
        const document = await vscode.workspace.openTextDocument(file.uri);
        const version = document.version;
        const eol = document.eol;
        const before = boundedDocumentText(document);
        const guarded = (): boolean =>
          !document.isClosed && document.version === version && document.eol === eol;
        if (
          before === undefined ||
          before.includes("\0") ||
          sourceFingerprint(before) !== file.fingerprint
        ) {
          skipped++;
          continue;
        }
        const planned = await matcher.preview(
          {
            source: before,
            preview: { options: { ...query, replace: replacement }, preserveCase, selected: hits },
          },
          signal,
        );
        if (planned.kind !== "preview" || !guarded()) {
          skipped++;
          continue;
        }
        if (normalizeEol(before) === planned.afterLf) continue;
        size += before.length + planned.afterLf.length;
        if (size > MAX_BATCH_CODE_UNITS) return result("rejected");
        const ranges = new Map(hits.map((hit) => [`${String(hit.from)}:${String(hit.to)}`, hit]));
        const textEdits = planned.edits.map((edit) => {
          const hit = ranges.get(`${String(edit.from)}:${String(edit.to)}`);
          if (hit === undefined) throw new Error("Missing replacement range");
          const range = new vscode.Range(
            hit.startLine,
            hit.startColumn,
            hit.endLine,
            hit.endColumn,
          );
          if (!range.isEqual(document.validateRange(range))) throw new Error("Invalid range");
          const lf = normalizeEol(edit.insert);
          return vscode.TextEdit.replace(
            range,
            eol === vscode.EndOfLine.CRLF ? lf.replaceAll("\n", "\r\n") : lf,
          );
        });
        if ((await physicalPath(file)) !== path || (await identityOf(path)) !== identity) {
          skipped++;
          continue;
        }
        const diskBefore = await stat(path, { bigint: true });
        if (!diskBefore.isFile() || physicalIdentity(path, diskBefore) !== identity) {
          skipped++;
          continue;
        }
        if (!document.isDirty) {
          const disk = await readSearchSource(file.uri, new Map(), signal, path);
          if (disk.kind !== "text" || sourceFingerprint(disk.text) !== file.fingerprint) {
            skipped++;
            continue;
          }
        }
        edits.set(document.uri.toString(), {
          document,
          version,
          before,
          after: planned.afterLf,
          edits: textEdits,
          guarded,
          requiresLease,
          physicalIdentity: identity,
          fileStillCurrent: () => {
            try {
              if (file.externalFollowFolder !== undefined && !externalLinkStillAllowed(file))
                return false;
              if (realpathSync.native(file.uri.fsPath) !== path) return false;
              const now = statSync(path, { bigint: true });
              return (
                now.isFile() &&
                physicalIdentity(path, now) === identity &&
                diskStamp(now) === diskStamp(diskBefore)
              );
            } catch {
              return false;
            }
          },
        });
      } catch {
        signal.throwIfAborted();
        skipped++;
      }
    }

    if (lock) {
      // Wait in parallel so an inactive panel cannot extend another panel's
      // input lock by an unbounded number of per-file timeout intervals.
      await Promise.all(
        [...edits.entries()].map(async ([uri, plan]) => {
          if (!plan.requiresLease || !plan.guarded()) return;
          const lease = await lock(plan.document, plan.version, signal);
          if (lease !== undefined) leases.set(uri, lease);
        }),
      );
    }
    signal.throwIfAborted();
    if (!trustedWorkspace() || JSON.stringify(activeLive()) !== JSON.stringify(initiallyLive))
      return result("rejected");
    for (const [uri, identity] of initialLiveIdentity)
      if (physicalSearchSourceNow(vscode.Uri.parse(uri).fsPath)?.identity !== identity)
        return result("rejected");
    const dirtyUrisByIdentity = new Map<string, Set<string>>();
    for (const source of vscode.workspace.textDocuments) {
      if (!source.isDirty || source.uri.scheme !== "file") continue;
      let stamp;
      try {
        stamp = physicalSearchSourceNow(source.uri.fsPath, true);
      } catch {
        // A missing file is not an alias. A path we cannot verify might be.
        return result("rejected");
      }
      if (stamp === undefined) continue;
      const uris = dirtyUrisByIdentity.get(stamp.identity) ?? new Set<string>();
      uris.add(source.uri.toString());
      dirtyUrisByIdentity.set(stamp.identity, uris);
    }
    const workspaceEdit = new vscode.WorkspaceEdit();
    for (const [uri, plan] of edits) {
      if (
        [...(dirtyUrisByIdentity.get(plan.physicalIdentity) ?? [])].some(
          (alias) => alias !== uri,
        ) ||
        !plan.fileStillCurrent()
      ) {
        edits.delete(uri);
        skipped++;
        continue;
      }
    }
    for (const [uri, plan] of edits) {
      if (!plan.guarded() || (plan.requiresLease && leases.get(uri)?.valid() !== true)) {
        if (plan.guarded() && plan.requiresLease) liveUnavailable++;
        edits.delete(uri);
        skipped++;
        continue;
      }
      workspaceEdit.set(plan.document.uri, [...plan.edits]);
    }
    if (!edits.size) return result("ok");
    // VS Code's public API has no exposed CAS parameter. There is no await
    // between the final version check and submitting this text-only batch.
    let accepted: boolean;
    try {
      accepted = await vscode.workspace.applyEdit(workspaceEdit);
    } catch {
      return result("uncertain");
    }
    let applied = 0;
    let intact = true;
    for (const plan of edits.values()) {
      const current = boundedDocumentText(plan.document);
      if (
        !plan.document.isClosed &&
        current === plan.before &&
        plan.document.version === plan.version
      )
        continue;
      intact = false;
      if (
        !plan.document.isClosed &&
        current !== undefined &&
        plan.document.version === plan.version + 1 &&
        normalizeEol(current) === plan.after
      )
        applied += plan.edits.length;
    }
    if (accepted && applied === [...edits.values()].reduce((n, plan) => n + plan.edits.length, 0))
      return result("ok", applied);
    // Do not try to roll back: Undo could discard a later user change.
    return result(!accepted && intact ? "rejected" : "uncertain", applied);
  } finally {
    for (const lease of leases.values()) lease.dispose();
    matcher.dispose();
  }
}

import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { access, chmod, lstat } from "node:fs/promises";
import { vscodeLocalizer } from "../localization.js";
import { searchWorkspace, type SearchFileResult, type WorkspaceQuery } from "./searchWorkspace.js";
import { boundedDocumentText } from "./fileSource.js";
import { WorkspaceReplacePreview } from "./WorkspaceReplacePreview.js";
import { replaceWorkspaceMatches } from "./WorkspaceReplaceService.js";
import { resolveWorkspaceFile, sourceFingerprint } from "./searchSnapshot.js";
import type { NativeSearchBridge } from "../editor/NativeSearchBridge.js";

export const WORKSPACE_SEARCH_VIEW = "vscodeMarkdownLiveEditor.workspaceSearch";
export const WORKSPACE_SEARCH_COMMAND = "vscodeMarkdownLiveEditor.findInWorkspace";
export const WORKSPACE_PREVIEW_COMMAND = "vscodeMarkdownLiveEditor.previewReplaceInWorkspace";

interface ActiveSearch {
  readonly id: number;
  readonly abort: AbortController;
  readonly query: WorkspaceQuery;
  readonly files: SearchFileResult[];
  complete: boolean;
  partial: boolean;
}

const t = vscodeLocalizer.t.bind(vscodeLocalizer);

export class WorkspaceSearchView implements vscode.WebviewViewProvider, vscode.Disposable {
  private view: vscode.WebviewView | undefined;
  private active: ActiveSearch | undefined;
  private ready = false;
  private replacing = false;
  private opening: AbortController | undefined;
  private wantsFocus: "search" | "preview" | undefined;
  private previewInFlight: AbortController | undefined;
  private readonly replacePreview: WorkspaceReplacePreview;
  private readonly worker: string;
  private readonly binary: string;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly native: NativeSearchBridge,
  ) {
    this.worker = vscode.Uri.joinPath(extensionUri, "dist", "workspace-match.cjs").fsPath;
    this.replacePreview = new WorkspaceReplacePreview(this.worker);
    this.binary = vscode.Uri.joinPath(
      extensionUri,
      "dist",
      "search-bin",
      process.platform === "win32" ? "rg.exe" : "rg",
    ).fsPath;
  }

  async focus(mode: "search" | "preview" = "search"): Promise<void> {
    this.wantsFocus = mode;
    await vscode.commands.executeCommand(WORKSPACE_SEARCH_VIEW + ".focus");
    this.focusInput();
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.stop();
    this.view = view;
    this.ready = false;
    const scripts = vscode.Uri.joinPath(this.extensionUri, "dist");
    view.webview.options = { enableScripts: true, localResourceRoots: [scripts] };
    const listener = view.webview.onDidReceiveMessage((value: unknown) => {
      if (this.view === view) void this.receive(value);
    });
    view.onDidDispose(() => {
      listener.dispose();
      if (this.view === view) {
        this.view = undefined;
        this.stop();
      }
    });
    view.webview.html = this.html(view.webview);
  }

  dispose(): void {
    this.replacePreview.dispose();
    this.stop();
    this.view = undefined;
  }

  private post(message: object): void {
    void this.view?.webview.postMessage(message);
  }

  private focusInput(): void {
    if (this.wantsFocus === undefined || !this.ready) return;
    this.post({ kind: "focus", mode: this.wantsFocus });
    this.wantsFocus = undefined;
  }

  private stop(): void {
    this.opening?.abort();
    this.opening = undefined;
    this.previewInFlight?.abort();
    this.previewInFlight = undefined;
    this.active?.abort.abort();
    this.active = undefined;
  }

  private async receive(value: unknown): Promise<void> {
    if (typeof value !== "object" || value === null || !("kind" in value)) return;
    if (value.kind === "ready") {
      this.ready = true;
      this.focusInput();
      return;
    }
    if (value.kind === "cancel") {
      this.stop();
      return;
    }
    if (value.kind === "cancel-preview") {
      this.previewInFlight?.abort();
      return;
    }
    if (value.kind === "preview") {
      const state = this.active;
      if (
        state === undefined ||
        !("id" in value) ||
        value.id !== state.id ||
        !("file" in value) ||
        typeof value.file !== "number" ||
        !Number.isSafeInteger(value.file) ||
        !("replacement" in value) ||
        typeof value.replacement !== "string" ||
        value.replacement.length > 10_000
      )
        return;
      const file = state.files[value.file];
      if (file === undefined) return;
      this.previewInFlight?.abort();
      const controller = new AbortController();
      this.previewInFlight = controller;
      let shown = false;
      try {
        shown = await this.replacePreview.open(
          file,
          state.query,
          value.replacement,
          "preserveCase" in value && value.preserveCase === true,
          controller.signal,
        );
      } catch {
        // Do not apply any changes or leave stale success on abort/failure.
      }
      if (!shown && this.active === state && !controller.signal.aborted)
        this.post({
          kind: "error",
          id: state.id,
          message: t("Could not preview this result. Search again and retry."),
        });
      return;
    }
    if (value.kind === "replace") {
      const state = this.active;
      if (
        state === undefined ||
        !state.complete ||
        this.replacing ||
        !("id" in value) ||
        value.id !== state.id ||
        !("scope" in value) ||
        !("replacement" in value) ||
        typeof value.replacement !== "string" ||
        value.replacement.length > 10_000
      )
        return;
      const replacement = value.replacement;
      const preserveCase = "preserveCase" in value && value.preserveCase === true;
      let targets;
      if (value.scope === "all") {
        if (state.partial) return;
        targets = state.files.map((file) => ({ file, hits: file.hits }));
      } else if (
        (value.scope === "file" || value.scope === "hit") &&
        "file" in value &&
        typeof value.file === "number" &&
        Number.isSafeInteger(value.file)
      ) {
        const file = state.files[value.file];
        if (file === undefined) return;
        if (value.scope === "file") targets = [{ file, hits: file.hits }];
        else {
          if (
            !("hit" in value) ||
            typeof value.hit !== "number" ||
            !Number.isSafeInteger(value.hit)
          )
            return;
          const hit = file.hits[value.hit];
          if (hit === undefined) return;
          targets = [{ file, hits: [hit] }];
        }
      } else return;
      if (targets.length === 0) return;
      this.replacing = true;
      this.post({ kind: "replace-working", id: state.id });
      try {
        if (value.scope === "all") {
          const confirm = t("Replace All");
          if (
            (await vscode.window.showWarningMessage(
              t(
                "Replace {0} matches in {1} files?",
                targets.reduce((sum, item) => sum + item.hits.length, 0),
                targets.length,
              ),
              { modal: true },
              confirm,
            )) !== confirm
          )
            return;
        }
        state.abort.signal.throwIfAborted();
        const result = await replaceWorkspaceMatches(
          this.worker,
          targets,
          state.query,
          replacement,
          preserveCase,
          state.abort.signal,
          (document, version, signal) => this.native.lockForReplacement(document, version, signal),
          () => this.native.replacementSessionUris(),
        );
        const message =
          result.outcome === "ok"
            ? t("{0} replacements applied; {1} files skipped.", result.applied, result.skipped)
            : result.outcome === "rejected"
              ? t("Replace was not applied. Search again and retry.")
              : t("Replace could not be verified. Inspect the files before retrying.");
        if (this.active === state)
          this.post({ kind: "replace-result", id: state.id, message, refresh: true });
        else vscode.window.setStatusBarMessage(message, 5000);
      } catch {
        if (!state.abort.signal.aborted && this.active === state)
          this.post({
            kind: "error",
            id: state.id,
            message: t("Replace could not be verified. Inspect the files before retrying."),
          });
      } finally {
        this.replacing = false;
        this.post({ kind: "replace-idle", id: state.id });
      }
      return;
    }
    if (value.kind === "open") {
      if (!("id" in value) || !("file" in value) || !("hit" in value)) return;
      const state = this.active;
      if (state === undefined || state.id !== value.id) return;
      if (
        typeof value.file === "number" &&
        Number.isSafeInteger(value.file) &&
        typeof value.hit === "number" &&
        Number.isSafeInteger(value.hit)
      )
        await this.openResult(state, value.file, value.hit);
      return;
    }
    if (value.kind !== "query" || !("id" in value) || typeof value.id !== "number") return;
    const query = decodeQuery(value);
    if (query === undefined || !Number.isSafeInteger(value.id)) return;
    this.stop();
    if (!query.search) return;
    if (
      !vscode.workspace.isTrusted ||
      !existsSync(this.worker) ||
      (!query.openOnly && !existsSync(this.binary))
    ) {
      this.post({
        kind: "error",
        id: value.id,
        message: t("Workspace search is unavailable here."),
      });
      return;
    }
    const active: ActiveSearch = {
      id: value.id,
      abort: new AbortController(),
      query,
      files: [],
      complete: false,
      partial: true,
    };
    this.active = active;
    try {
      if (!query.openOnly) await ensureBinaryExecutable(this.binary);
      if (this.active !== active) return;
      const result = await searchWorkspace(
        this.binary,
        this.worker,
        query,
        active.abort.signal,
        (file) => {
          if (this.active !== active) return;
          const index = active.files.push(file) - 1;
          this.post({ kind: "file", id: active.id, index, label: file.label, hits: file.hits });
        },
      );
      if (this.active === active) {
        active.complete = !result.invalid;
        active.partial = result.truncated || result.skipped !== 0;
        this.post({
          kind: "done",
          canReplace: active.complete,
          canReplaceAll: active.complete && !active.partial,
          id: active.id,
          summary: result.invalid
            ? t("Invalid regular expression.")
            : t("{0} matches in {1} files", result.count, active.files.length) +
              (result.truncated ? " · " + t("Result limit reached") : "") +
              (result.skipped ? " · " + t("{0} files not searched", result.skipped) : ""),
        });
      }
    } catch {
      if (this.active === active)
        this.post({ kind: "error", id: active.id, message: t("Workspace search did not finish.") });
    }
  }

  private async openResult(state: ActiveSearch, index: number, ordinal: number): Promise<void> {
    const file = state.files[index];
    const original = file?.hits[ordinal];
    if (file === undefined || original === undefined) return;
    this.opening?.abort();
    const opening = new AbortController();
    this.opening = opening;
    const stillCurrent = (): boolean => this.active === state && !opening.signal.aborted;
    const refresh = (): void => {
      if (stillCurrent())
        vscode.window.setStatusBarMessage(
          t("The match changed. Search again for the latest results."),
          4000,
        );
    };
    try {
      if (!state.query.openOnly) {
        const physical = await resolveWorkspaceFile(file.uri.fsPath, file.realRoots);
        if (physical === undefined) {
          refresh();
          return;
        }
      }
      if (!stillCurrent()) return;
      const document = await vscode.workspace.openTextDocument(file.uri);
      const version = document.version;
      const text = boundedDocumentText(document);
      if (!stillCurrent() || document.isClosed) return;
      // An ordinal is not an identity: a new earlier match could change the target.
      if (text === undefined || sourceFingerprint(text) !== file.fingerprint) {
        refresh();
        return;
      }
      const selection = new vscode.Selection(
        original.startLine,
        original.startColumn,
        original.endLine,
        original.endColumn,
      );
      if (document.languageId === "markdown")
        await this.native.revealWorkspaceMatch(document, selection, version, opening.signal);
      else await vscode.window.showTextDocument(document, { selection, preserveFocus: false });
    } catch {
      if (stillCurrent())
        vscode.window.setStatusBarMessage(t("Could not open the search result."), 4000);
    }
  }

  private html(webview: vscode.Webview): string {
    const nonce = randomBytes(18).toString("base64");
    const script = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "dist", "workspace-search.js"),
    );
    const css = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "dist", "workspace-search.css"),
    );
    const label = (value: string): string => escapeHtml(t(value));
    return (
      '<!DOCTYPE html><html><head><meta charset="UTF-8">' +
      '<meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src ' +
      webview.cspSource +
      "; script-src 'nonce-" +
      nonce +
      "'\">" +
      '<link rel="stylesheet" href="' +
      css.toString() +
      '"></head><body><main>' +
      '<form id="form"><label for="query">' +
      label("Search workspace") +
      "</label>" +
      '<textarea id="query" rows="2" maxlength="10000" spellcheck="false"></textarea>' +
      '<div class="toolbar">' +
      '<button type="button" id="case" aria-pressed="false" aria-label="' +
      label("Match Case") +
      '">Aa</button>' +
      '<button type="button" id="word" aria-pressed="false" aria-label="' +
      label("Match Whole Word") +
      '">ab</button>' +
      '<button type="button" id="regex" aria-pressed="false" aria-label="' +
      label("Use Regular Expression") +
      '">.*</button>' +
      '<button type="submit">' +
      label("Search") +
      "</button>" +
      '<button type="button" id="clear">' +
      label("Clear") +
      "</button></div>" +
      '<details class="scope"><summary>' +
      label("Search scope") +
      "</summary>" +
      '<label for="include">' +
      label("Files to include") +
      '</label><input id="include" maxlength="1024" type="text">' +
      '<label for="exclude">' +
      label("Files to exclude") +
      '</label><input id="exclude" maxlength="1024" type="text">' +
      "</details>" +
      '<label class="option"><input id="ignore" type="checkbox" checked> ' +
      label("Use exclusions and ignore files") +
      "</label>" +
      '<label class="option"><input id="openOnly" type="checkbox"> ' +
      label("Search only open editors") +
      "</label></form>" +
      '<details class="scope" id="replace-section"><summary>' +
      label("Replace") +
      "</summary>" +
      '<label for="replacement">' +
      label("Replace with") +
      "</label>" +
      '<input id="replacement" maxlength="10000" type="text" spellcheck="false">' +
      '<label class="option"><input id="preserve" type="checkbox"> ' +
      label("Preserve Case") +
      "</label>" +
      '<button type="button" id="replace-all" disabled>' +
      label("Replace All") +
      "</button></details>" +
      '<p id="status" role="status" data-preview="' +
      label("Preview replacements in this file") +
      '" data-replace-file="' +
      label("Replace found matches in this file") +
      '" data-replace-hit="' +
      label("Replace this match") +
      '" data-searching="' +
      label("Searching…") +
      '"></p>' +
      '<div id="results"></div><button type="button" id="more" hidden>' +
      label("Show more results") +
      "</button></main>" +
      '<script nonce="' +
      nonce +
      '" src="' +
      script.toString() +
      '"></script></body></html>'
    );
  }
}

function decodeQuery(value: object): WorkspaceQuery | undefined {
  if (!("search" in value) || typeof value.search !== "string" || value.search.length > 10_000)
    return;
  return {
    search: value.search,
    include:
      "include" in value && typeof value.include === "string" ? value.include.slice(0, 1024) : "",
    exclude:
      "exclude" in value && typeof value.exclude === "string" ? value.exclude.slice(0, 1024) : "",
    caseSensitive: "caseSensitive" in value && value.caseSensitive === true,
    wholeWord: "wholeWord" in value && value.wholeWord === true,
    regexp: "regexp" in value && value.regexp === true,
    useIgnore: !("useIgnore" in value) || value.useIgnore !== false,
    openOnly: "openOnly" in value && value.openOnly === true,
  };
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/gu, (char) => {
    const entities: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };
    return entities[char] ?? char;
  });
}

/** A VSIX extraction may discard POSIX mode bits. Never chmod a symbolic link. */
async function ensureBinaryExecutable(filename: string): Promise<void> {
  if (process.platform === "win32") return;
  const entry = await lstat(filename);
  if (!entry.isFile()) throw new Error("Bundled ripgrep is not a regular file");
  try {
    await access(filename, constants.X_OK);
  } catch {
    await chmod(filename, 0o755);
    await access(filename, constants.X_OK);
  }
}

import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { vscodeLocalizer } from "../localization.js";
import { searchWorkspace, type SearchFileResult, type WorkspaceQuery } from "./searchWorkspace.js";
import { WorkspaceMatcher } from "./matcher.js";
import type { NativeSearchBridge } from "../editor/NativeSearchBridge.js";

export const WORKSPACE_SEARCH_VIEW = "vscodeMarkdownLiveEditor.workspaceSearch";
export const WORKSPACE_SEARCH_COMMAND = "vscodeMarkdownLiveEditor.findInWorkspace";

interface ActiveSearch {
  readonly id: number;
  readonly abort: AbortController;
  readonly query: WorkspaceQuery;
  readonly files: SearchFileResult[];
}

const t = vscodeLocalizer.t.bind(vscodeLocalizer);

export class WorkspaceSearchView implements vscode.WebviewViewProvider, vscode.Disposable {
  private view: vscode.WebviewView | undefined;
  private active: ActiveSearch | undefined;
  private ready = false;
  private wantsFocus = false;
  private readonly worker: string;
  private readonly binary: string;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly native: NativeSearchBridge,
  ) {
    this.worker = vscode.Uri.joinPath(extensionUri, "dist", "workspace-match.cjs").fsPath;
    this.binary = vscode.Uri.joinPath(
      extensionUri,
      "dist",
      "search-bin",
      process.platform === "win32" ? "rg.exe" : "rg",
    ).fsPath;
  }

  async focus(): Promise<void> {
    this.wantsFocus = true;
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
    this.stop();
    this.view = undefined;
  }

  private post(message: object): void {
    void this.view?.webview.postMessage(message);
  }

  private focusInput(): void {
    if (!this.wantsFocus || !this.ready) return;
    this.wantsFocus = false;
    this.post({ kind: "focus" });
  }

  private stop(): void {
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
    if (!vscode.workspace.isTrusted || !existsSync(this.worker) || !existsSync(this.binary)) {
      this.post({
        kind: "error",
        id: value.id,
        message: t("Workspace search is unavailable here."),
      });
      return;
    }
    const active: ActiveSearch = { id: value.id, abort: new AbortController(), query, files: [] };
    this.active = active;
    try {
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
      if (this.active === active)
        this.post({
          kind: "done",
          id: active.id,
          summary: result.invalid
            ? t("Invalid regular expression.")
            : t("{0} matches in {1} files", result.count, active.files.length) +
              (result.truncated ? " · " + t("Result limit reached") : "") +
              (result.skipped ? " · " + t("{0} files not searched", result.skipped) : ""),
        });
    } catch {
      if (this.active === active)
        this.post({ kind: "error", id: active.id, message: t("Workspace search did not finish.") });
    }
  }

  private async openResult(state: ActiveSearch, index: number, ordinal: number): Promise<void> {
    const file = state.files[index];
    const original = file?.hits[ordinal];
    if (file === undefined || original === undefined) return;
    const matcher = new WorkspaceMatcher(this.worker);
    try {
      const document = await vscode.workspace.openTextDocument(file.uri);
      const version = document.version;
      // Recompute against the current buffer, even for a just-opened file.
      const result = await matcher.match(
        { source: document.getText(), options: state.query, limit: ordinal + 1 },
        state.abort.signal,
      );
      if (this.active !== state || document.version !== version || document.isClosed) return;
      const hit = result.hits[ordinal];
      const fallback = new vscode.Position(Math.min(original.startLine, document.lineCount - 1), 0);
      const selection =
        hit === undefined
          ? new vscode.Selection(fallback, fallback)
          : new vscode.Selection(hit.startLine, hit.startColumn, hit.endLine, hit.endColumn);
      if (hit === undefined)
        vscode.window.setStatusBarMessage(
          t("The match changed. Search again for the latest results."),
          4000,
        );
      if (document.languageId === "markdown")
        await this.native.revealWorkspaceMatch(document, selection, version);
      else await vscode.window.showTextDocument(document, { selection, preserveFocus: false });
    } catch {
      if (this.active === state)
        vscode.window.setStatusBarMessage(t("Could not open the search result."), 4000);
    } finally {
      matcher.dispose();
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
      '<p id="status" role="status" data-searching="' +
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

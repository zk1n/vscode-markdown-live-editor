import * as vscode from "vscode";
import { WorkspaceReplacementLease, type ReplacementLease } from "./WorkspaceReplacementLease.js";
import { vscodeLocalizer } from "../localization.js";
import { PROTOCOL_VERSION } from "../../protocol/messages.js";
import type { NativeSearchRequest } from "../../protocol/nativeSearchMessages.js";
import type { MarkdownEditorStateReport } from "./MarkdownEditorSessionRegistry.js";

/** Converts canonical LF offsets without mistaking CRLF bytes for editor columns. */
export function protocolPosition(document: vscode.TextDocument, offset: number): vscode.Position {
  const lines = document.getText().replace(/\r\n/gu, "\n").split("\n");
  let remaining = offset;
  for (const [index, line] of lines.entries()) {
    if (remaining <= line.length) return new vscode.Position(index, remaining);
    remaining -= line.length + 1;
  }
  throw new Error("検索対象の選択位置が文書の範囲外です。");
}
export function protocolOffset(document: vscode.TextDocument, position: vscode.Position): number {
  let offset = position.character;
  for (let line = 0; line < position.line; line += 1)
    offset += document.lineAt(line).text.length + 1;
  return offset;
}

export interface WorkspaceSearchRange {
  readonly from: number;
  readonly to: number;
}

interface Session {
  readonly document: vscode.TextDocument;
  readonly panel: vscode.WebviewPanel;
  readonly sessionId: string;
  controllerId: string | undefined;
  pendingSelection:
    | {
        readonly version: number;
        readonly selection: vscode.Selection;
        readonly workspace?: true;
        readonly ranges?: readonly WorkspaceSearchRange[];
        readonly signal?: AbortSignal;
      }
    | undefined;
  pendingHighlights?: {
    readonly version: number;
    readonly ranges: readonly WorkspaceSearchRange[];
    readonly signal: AbortSignal;
  };
  hasWorkspaceHighlights?: boolean;
  busy: boolean;
  readonly replace: WorkspaceReplacementLease;
}
export class NativeSearchBridge implements vscode.Disposable {
  private readonly sessions = new Set<Session>();
  private readonly shown = new vscode.EventEmitter<vscode.TextDocument>();
  public readonly onDidShowWorkspaceEditor = this.shown.event;
  private readonly opening = new Map<string, NonNullable<Session["pendingSelection"]>>();
  private workspaceCurrent: Session | undefined;
  public register(
    document: vscode.TextDocument,
    panel: vscode.WebviewPanel,
    sessionId: string,
  ): {
    ready(controllerId: string): void;
    replaceAck(controllerId: string, token: string, version: number, accepted: boolean): void;
    report(report: MarkdownEditorStateReport): void;
    search(request: NativeSearchRequest): Promise<void>;
    dispose(): void;
  } {
    const session: Session = {
      document,
      panel,
      sessionId,
      controllerId: undefined,
      pendingSelection: this.opening.get(document.uri.toString()),
      busy: false,
      replace: new WorkspaceReplacementLease(
        (message) => panel.webview.postMessage(message),
        () => document.version,
      ),
    };
    this.opening.delete(document.uri.toString());
    this.sessions.add(session);
    let wasVisible = panel.visible;
    const visibility = panel.onDidChangeViewState(() => {
      if (panel.visible) session.replace.retryUnlock();
      if (panel.visible && !wasVisible && session.controllerId !== undefined)
        this.shown.fire(document);
      wasVisible = panel.visible;
    });
    return {
      ready: (controllerId) => {
        if (session.controllerId !== controllerId) {
          session.replace.controllerChanged();
          session.controllerId = controllerId;
          if (panel.visible) this.shown.fire(document);
        }
      },
      replaceAck: (controllerId, token, version, accepted) => {
        if (session.controllerId === controllerId)
          session.replace.acknowledge(controllerId, token, version, accepted);
      },
      report: (report) => {
        const highlights = session.pendingHighlights;
        if (
          highlights &&
          panel.visible &&
          session.controllerId !== undefined &&
          report.documentVersion === document.version &&
          !report.composing &&
          !report.recoveryActive &&
          !report.barrierActive &&
          !report.pendingSourceEdits
        ) {
          delete session.pendingHighlights;
          if (!highlights.signal.aborted && document.version === highlights.version) {
            session.hasWorkspaceHighlights = true;
            void panel.webview.postMessage({
              kind: "workspace-search-highlights",
              protocolVersion: PROTOCOL_VERSION,
              documentUri: document.uri.toString(),
              sessionId,
              controllerId: session.controllerId,
              documentVersion: highlights.version,
              ranges: highlights.ranges,
            });
          }
        }
        if (
          session.pendingSelection === undefined ||
          !panel.active ||
          report.documentVersion !== document.version ||
          report.composing ||
          report.recoveryActive ||
          report.barrierActive ||
          (session.pendingSelection.workspace === true && report.pendingSourceEdits === true) ||
          session.controllerId === undefined
        )
          return;
        const pending = session.pendingSelection;
        session.pendingSelection = undefined;
        if (pending.signal?.aborted === true) return;
        if (pending.version !== document.version) {
          if (pending.workspace === true)
            vscode.window.setStatusBarMessage(
              vscodeLocalizer.t("The match changed. Search again for the latest results."),
              4000,
            );
          return;
        }
        const selection = pending.selection;
        if (pending.workspace === true && this.workspaceCurrent !== session) {
          this.demoteWorkspaceCurrent();
          this.workspaceCurrent = session;
        }
        if (pending.ranges) session.hasWorkspaceHighlights = true;
        void panel.webview.postMessage({
          kind: pending.workspace === true ? "workspace-search-reveal" : "native-search-return",
          protocolVersion: PROTOCOL_VERSION,
          documentUri: document.uri.toString(),
          sessionId,
          controllerId: session.controllerId,
          documentVersion: document.version,
          anchor: protocolOffset(document, selection.anchor),
          head: protocolOffset(document, selection.active),
          ...(pending.ranges ? { ranges: pending.ranges } : {}),
        });
      },
      search: async (request) => {
        if (session.busy) return;
        session.busy = true;
        let note: string | undefined;
        try {
          if (
            !this.sessions.has(session) ||
            !panel.active ||
            session.replace.locked ||
            document.isClosed ||
            request.documentUri !== document.uri.toString() ||
            request.sessionId !== sessionId ||
            request.controllerId !== session.controllerId ||
            request.documentVersion !== document.version
          )
            throw new Error("文書の状態が変わったため検索への移動を取り消しました。");
          const selection = new vscode.Selection(
            protocolPosition(document, request.anchor),
            protocolPosition(document, request.head),
          );
          const editor = await vscode.window.showTextDocument(document, {
            viewColumn: panel.viewColumn ?? vscode.ViewColumn.Active,
            preview: false,
            preserveFocus: false,
            selection,
          });
          if (
            !this.sessions.has(session) ||
            document.version !== request.documentVersion ||
            vscode.window.activeTextEditor !== editor ||
            editor.document !== document
          )
            throw new Error("文書または表示先が変わったため検索の起動を取り消しました。");
          await vscode.commands.executeCommand(
            request.mode === "find" ? "actions.find" : "editor.action.startFindReplaceAction",
          );
          vscode.window.setStatusBarMessage(
            "Markdown Live Editor: 検索・置換後は「Live Editorへ戻る」から戻れます。",
            4000,
          );
        } catch (error) {
          note = error instanceof Error ? error.message : "標準検索を開けませんでした。";
          vscode.window.setStatusBarMessage(note, 4000);
        } finally {
          session.busy = false;
          if (this.sessions.has(session))
            await panel.webview.postMessage({
              kind: "native-search-finished",
              protocolVersion: PROTOCOL_VERSION,
              documentUri: document.uri.toString(),
              sessionId,
              controllerId: request.controllerId,
              ...(note === undefined ? {} : { note }),
            });
        }
      },
      dispose: () => {
        visibility.dispose();
        session.replace.dispose();
        this.sessions.delete(session);
        if (this.workspaceCurrent === session) this.workspaceCurrent = undefined;
      },
    };
  }
  public replacementSessionUris(): string[] {
    return [...this.sessions].map(({ document }) => document.uri.toString());
  }

  public async lockForReplacement(
    document: vscode.TextDocument,
    version: number,
    signal: AbortSignal,
  ): Promise<ReplacementLease | undefined> {
    const sessions = [...this.sessions].filter((session) => session.document === document);
    if (sessions.length === 0) return undefined;
    const leases: ReplacementLease[] = [];
    const dispose = (): void => {
      for (const lease of leases) lease.dispose();
    };
    try {
      await Promise.all(
        sessions.map(async (session) => {
          const controllerId = session.controllerId;
          if (controllerId === undefined || session.busy || document.version !== version) return;
          const lease = await session.replace.acquire(
            {
              documentUri: document.uri.toString(),
              sessionId: session.sessionId,
              controllerId,
            },
            version,
            signal,
          );
          if (lease !== undefined) leases.push(lease);
        }),
      );
      if (leases.length !== sessions.length) {
        dispose();
        return;
      }
      return {
        valid: () =>
          !signal.aborted &&
          !document.isClosed &&
          document.version === version &&
          [...this.sessions].filter((session) => session.document === document).length ===
            sessions.length &&
          leases.every((lease) => lease.valid()),
        dispose,
      };
    } catch {
      dispose();
      return undefined;
    }
  }

  public async returnToLive(): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (editor?.document.languageId !== "markdown") return;
    const session = [...this.sessions]
      .reverse()
      .find(
        (candidate) =>
          candidate.document === editor.document &&
          candidate.panel.viewColumn === editor.viewColumn,
      );
    if (session !== undefined) {
      session.pendingSelection = { version: editor.document.version, selection: editor.selection };
      session.panel.reveal(editor.viewColumn, false);
    } else {
      await vscode.commands.executeCommand(
        "vscode.openWith",
        editor.document.uri,
        "vscodeMarkdownLiveEditor.editor",
        editor.viewColumn,
      );
    }
  }
  public hasVisibleWorkspaceEditor(document: vscode.TextDocument): boolean {
    return [...this.sessions].some((item) => item.document === document && item.panel.visible);
  }

  public showWorkspaceHighlights(
    document: vscode.TextDocument,
    version: number,
    ranges: readonly WorkspaceSearchRange[],
    signal: AbortSignal,
  ): void {
    for (const session of this.sessions) {
      if (session.document !== document || !session.panel.visible || !session.controllerId)
        continue;
      session.pendingHighlights = { version, ranges, signal };
      void session.panel.webview.postMessage({
        kind: "workspace-search-reveal-sync",
        protocolVersion: PROTOCOL_VERSION,
        documentUri: document.uri.toString(),
        sessionId: session.sessionId,
        controllerId: session.controllerId,
      });
    }
  }

  public clearWorkspaceHighlights(): void {
    this.workspaceCurrent = undefined;
    for (const session of this.sessions) {
      delete session.pendingHighlights;
      if (!session.hasWorkspaceHighlights || !session.controllerId) continue;
      session.hasWorkspaceHighlights = false;
      void session.panel.webview.postMessage({
        kind: "workspace-search-highlights-clear",
        protocolVersion: PROTOCOL_VERSION,
        documentUri: session.document.uri.toString(),
        sessionId: session.sessionId,
        controllerId: session.controllerId,
      });
    }
  }

  /** A successful result jump owns the current mark; keep other panes' passive marks. */
  public demoteWorkspaceCurrent(): void {
    const session = this.workspaceCurrent;
    this.workspaceCurrent = undefined;
    if (!session?.controllerId) return;
    void session.panel.webview.postMessage({
      kind: "workspace-search-current-demote",
      protocolVersion: PROTOCOL_VERSION,
      documentUri: session.document.uri.toString(),
      sessionId: session.sessionId,
      controllerId: session.controllerId,
    });
  }

  /** Navigate to a version-checked range via the existing guarded Live reveal path. */
  public async revealWorkspaceMatch(
    document: vscode.TextDocument,
    selection: vscode.Selection,
    version: number,
    signal: AbortSignal,
    ranges: readonly WorkspaceSearchRange[],
  ): Promise<void> {
    if (signal.aborted || document.isClosed || document.version !== version) return;
    const pending = { selection, version, signal, workspace: true, ranges } as const;
    const session = [...this.sessions].reverse().find((item) => item.document === document);
    if (session !== undefined) {
      session.pendingSelection = pending;
      session.panel.reveal(session.panel.viewColumn, false);
      // A tab that is already active might not emit a new view-state event.
      if (session.controllerId !== undefined)
        await session.panel.webview.postMessage({
          kind: "workspace-search-reveal-sync",
          protocolVersion: PROTOCOL_VERSION,
          documentUri: document.uri.toString(),
          sessionId: session.sessionId,
          controllerId: session.controllerId,
        });
      return;
    }
    const key = document.uri.toString();
    this.opening.set(key, pending);
    const discard = (): void => {
      if (this.opening.get(key) === pending) this.opening.delete(key);
    };
    signal.addEventListener("abort", discard, { once: true });
    try {
      await vscode.commands.executeCommand(
        "vscode.openWith",
        document.uri,
        "vscodeMarkdownLiveEditor.editor",
      );
    } catch (error) {
      discard();
      throw error;
    }
  }

  public dispose(): void {
    for (const session of this.sessions) session.replace.dispose();
    this.sessions.clear();
    this.opening.clear();
    this.shown.dispose();
  }
}

import * as vscode from "vscode";

import { disabledDiagnosticLog, type DiagnosticLog } from "../../core/diagnostics/diagnosticLog.js";
import { textFingerprint } from "../../core/diagnostics/textFingerprint.js";
import type {
  DocumentPort,
  DocumentPortResult,
  DocumentSnapshot,
} from "../../core/sync/documentSyncCoordinator.js";

/**
 * The VS Code boundary for the pure coordinator. It deliberately retains no
 * document text: every result is reread from VS Code's TextDocument.
 */
export class VscodeDocumentPort implements DocumentPort {
  private readonly savesInProgress = new Set<string>();
  private readonly replacementsInProgress = new Map<string, PendingDocumentChange>();
  private readonly historyInProgress = new Map<string, string>();
  private nextHistoryInvocation = 1;

  public constructor(private readonly diagnostics: DiagnosticLog = disabledDiagnosticLog) {}

  public isSaving(documentUri: string): boolean {
    return this.savesInProgress.has(documentUri);
  }

  /**
   * Classifies only the exact TextDocument update currently expected from this
   * port's WorkspaceEdit.  All other changes, including a concurrent update,
   * remain external and must be broadcast to sessions.
   */
  public classifyDocumentChange(event: vscode.TextDocumentChangeEvent): "own" | "external" {
    const document = event.document;
    const pending = this.replacementsInProgress.get(document.uri.toString());
    const historyInvocationId = this.historyInProgress.get(document.uri.toString());
    const change = event.contentChanges.length === 1 ? event.contentChanges[0] : undefined;
    const versionMatches =
      pending !== undefined && document.version === pending.expectedVersion + 1;
    const targetMatches = pending?.targetText === toProtocolText(document.getText());
    const replacementMatches =
      pending?.kind === "replacement" &&
      change !== undefined &&
      toProtocolText(change.text) === pending.targetText;
    const eolMatches = pending?.kind === "set-eol" && document.eol === pending.eol;
    const replacementOwn =
      pending?.kind === "replacement" && versionMatches && targetMatches && replacementMatches;
    const setEndOfLineOwn =
      pending?.kind === "set-eol" && versionMatches && targetMatches && eolMatches;
    const classification = replacementOwn || setEndOfLineOwn ? "own" : "external";
    this.diagnostics.record("port.document-change.classified", {
      classification,
      contentChangeCount: event.contentChanges.length,
      documentUri: document.uri.toString(),
      documentVersion: document.version,
      historyInvocationId: historyInvocationId ?? "",
      pendingCausalId: pending?.causalId ?? "",
      pendingKind: pending?.kind ?? "",
      pendingMarkerPresent: pending !== undefined,
      applyEditSettled: pending?.applyEditSettled ?? false,
      pendingExpectedVersion: pending?.expectedVersion ?? -1,
      replacementMatches,
      targetMatches,
      versionMatches,
      eolMatches,
    });
    return classification;
  }

  public readDocument(documentUri: string): Promise<DocumentSnapshot> {
    return Promise.resolve(this.snapshot(this.requireDocument(documentUri)));
  }

  public async replaceDocument(
    documentUri: string,
    expectedVersion: number,
    text: string,
    causalId?: string,
  ): Promise<DocumentPortResult> {
    const document = this.requireDocument(documentUri);
    this.diagnostics.record("port.replace.requested", {
      dirty: document.isDirty,
      expectedVersion,
      textLength: text.length,
      version: document.version,
      causalId: causalId ?? "untraced",
    });
    if (document.version !== expectedVersion) {
      return this.rejected(
        document,
        "The document version changed before the edit could be applied.",
      );
    }

    const workspaceEdit = new vscode.WorkspaceEdit();
    workspaceEdit.replace(
      document.uri,
      fullDocumentRange(document),
      toDocumentText(text, document.eol),
    );

    // WorkspaceEdit has no compare-and-swap version API. Checking immediately
    // before apply is the strongest public guard available; the coordinator
    // always verifies the resulting authoritative snapshot afterwards.
    if (document.version !== expectedVersion) {
      return this.rejected(
        document,
        "The document version changed before the edit could be applied.",
      );
    }

    const pending: PendingReplacement = {
      kind: "replacement",
      expectedVersion,
      targetText: text,
      causalId: causalId ?? "untraced",
      applyEditSettled: false,
    };
    this.replacementsInProgress.set(documentUri, pending);
    let applied: boolean;
    let snapshot: DocumentSnapshot;
    try {
      applied = await vscode.workspace.applyEdit(workspaceEdit);
      pending.applyEditSettled = true;
      snapshot = await this.readDocument(documentUri);
    } finally {
      if (this.replacementsInProgress.get(documentUri) === pending) {
        this.replacementsInProgress.delete(documentUri);
      }
    }
    this.diagnostics.record("port.replace.result", {
      applied,
      dirty: document.isDirty,
      documentVersion: snapshot.documentVersion,
      causalId: pending.causalId,
      textLength: snapshot.text.length,
    });
    return applied
      ? { kind: "applied", snapshot }
      : { kind: "rejected", snapshot, note: "VS Code rejected the document edit." };
  }

  public async setEndOfLine(
    documentUri: string,
    expectedVersion: number,
    eol: "lf" | "crlf",
    attemptId = "untraced",
  ): Promise<DocumentPortResult> {
    const document = this.requireDocument(documentUri);
    const requestedEol = eol === "crlf" ? vscode.EndOfLine.CRLF : vscode.EndOfLine.LF;
    const before = this.snapshot(document);
    this.diagnostics.record("port.set-eol.requested", {
      attemptId,
      documentUri,
      expectedVersion,
      requestedEol: eol,
      version: document.version,
    });
    if (document.version !== expectedVersion) {
      return this.rejected(
        document,
        "The document version changed before the EOL operation could be applied.",
      );
    }
    if (document.eol === requestedEol) {
      return { kind: "applied", snapshot: before };
    }

    const workspaceEdit = new vscode.WorkspaceEdit();
    workspaceEdit.set(document.uri, [vscode.TextEdit.setEndOfLine(requestedEol)]);

    // WorkspaceEdit has no compare-and-swap API. Keep the same immediately
    // before-apply guard used by text replacement, then verify both EOL and
    // canonical text from the authoritative TextDocument.
    if (document.version !== expectedVersion) {
      return this.rejected(
        document,
        "The document version changed before the EOL operation could be applied.",
      );
    }

    const pending: PendingSetEndOfLine = {
      kind: "set-eol",
      expectedVersion,
      targetText: before.text,
      eol: requestedEol,
      causalId: attemptId,
      applyEditSettled: false,
    };
    this.replacementsInProgress.set(documentUri, pending);
    let applied: boolean;
    let snapshot: DocumentSnapshot;
    try {
      applied = await vscode.workspace.applyEdit(workspaceEdit);
      pending.applyEditSettled = true;
      snapshot = await this.readDocument(documentUri);
    } finally {
      if (this.replacementsInProgress.get(documentUri) === pending) {
        this.replacementsInProgress.delete(documentUri);
      }
    }
    const eolMatches = document.eol === requestedEol;
    const canonicalTextMatches = snapshot.text === before.text;
    this.diagnostics.record("port.set-eol.result", {
      applied,
      attemptId,
      canonicalTextMatches,
      documentUri,
      documentVersion: snapshot.documentVersion,
      eolMatches,
      requestedEol: eol,
    });
    if (!applied) {
      return { kind: "rejected", snapshot, note: "VS Code rejected the EOL operation." };
    }
    if (!eolMatches) {
      return {
        kind: "rejected",
        snapshot,
        note: "VS Code did not apply the requested document EOL.",
      };
    }
    if (!canonicalTextMatches) {
      return {
        kind: "rejected",
        snapshot,
        note: "VS Code changed canonical document text while applying EOL.",
      };
    }
    return { kind: "applied", snapshot };
  }

  public async saveDocument(
    documentUri: string,
    shortcutAttemptId = "untraced",
  ): Promise<DocumentPortResult> {
    const document = this.requireDocument(documentUri);
    this.diagnostics.record("port.save.requested", {
      documentUri,
      dirty: document.isDirty,
      documentVersion: document.version,
      shortcutAttemptId,
    });
    this.savesInProgress.add(documentUri);
    try {
      const saved = await document.save();
      const persisted = this.snapshot(document);
      // Verify with the active document's encoding, including per-file overrides.
      const encoding = document.encoding;
      const bytes = await vscode.workspace.fs.readFile(document.uri);
      const diskText = toProtocolText(await vscode.workspace.decode(bytes, { encoding }));
      const snapshot = this.snapshot(document);
      const authorityStable =
        !document.isClosed &&
        document.encoding === encoding &&
        snapshot.documentVersion === persisted.documentVersion;
      const clean = !document.isDirty;
      const diskMatches = diskText === snapshot.text;
      this.diagnostics.record("port.save.result", {
        authorityStable,
        authorityTextLength: snapshot.text.length,
        authorityTextFingerprint: textFingerprint(snapshot.text),
        clean,
        diskTextLength: diskText.length,
        diskTextFingerprint: textFingerprint(diskText),
        diskMatches,
        dirty: document.isDirty,
        documentUri,
        documentVersion: snapshot.documentVersion,
        saved,
        textLength: snapshot.text.length,
      });
      if (clean && diskMatches && authorityStable) {
        // `TextDocument.save()` can complete after another save has already
        // made the document clean. The persistent postcondition, rather than
        // its boolean alone, decides whether this FIFO Save barrier succeeded.
        return { kind: "applied", snapshot };
      }

      return {
        kind: "rejected",
        snapshot,
        note: authorityStable
          ? saveFailureNote(saved, clean, diskMatches)
          : "The authoritative TextDocument changed while verifying Save.",
      };
    } finally {
      this.savesInProgress.delete(documentUri);
    }
  }

  public async undoDocument(
    documentUri: string,
    shortcutAttemptId?: string,
  ): Promise<DocumentPortResult> {
    return this.executeHistoryCommand(documentUri, "undo", shortcutAttemptId);
  }

  public async redoDocument(
    documentUri: string,
    shortcutAttemptId?: string,
  ): Promise<DocumentPortResult> {
    return this.executeHistoryCommand(documentUri, "redo", shortcutAttemptId);
  }

  private async executeHistoryCommand(
    documentUri: string,
    command: "undo" | "redo",
    shortcutAttemptId = "untraced",
  ): Promise<DocumentPortResult> {
    const document = this.requireDocument(documentUri);
    const commandInvocationId = `history-${String(this.nextHistoryInvocation)}`;
    this.nextHistoryInvocation += 1;
    const before = this.snapshot(document);
    const activeBefore = isActiveCustomEditorDocument(documentUri);
    this.diagnostics.record("port.history.requested", {
      activeCustomEditor: activeBefore,
      command,
      commandInvocationId,
      dirty: document.isDirty,
      documentUri,
      beforeDocumentVersion: before.documentVersion,
      textFingerprint: textFingerprint(before.text),
      textLength: before.text.length,
      shortcutAttemptId,
    });
    if (!activeBefore) {
      return this.rejected(
        document,
        "Undo/Redo was not executed because this custom editor document is not active.",
      );
    }
    this.historyInProgress.set(documentUri, commandInvocationId);
    let snapshot: DocumentSnapshot;
    try {
      await vscode.commands.executeCommand(command);
      snapshot = await this.readDocument(documentUri);
    } finally {
      this.historyInProgress.delete(documentUri);
    }
    this.diagnostics.record("port.history.result", {
      activeCustomEditor: isActiveCustomEditorDocument(documentUri),
      command,
      commandInvocationId,
      dirty: document.isDirty,
      documentUri,
      afterDocumentVersion: snapshot.documentVersion,
      textFingerprint: textFingerprint(snapshot.text),
      textLength: snapshot.text.length,
    });
    return { kind: "applied", snapshot };
  }

  private requireDocument(documentUri: string): vscode.TextDocument {
    const document = vscode.workspace.textDocuments.find(
      (candidate) => candidate.uri.toString() === documentUri,
    );
    if (document === undefined || document.isClosed) {
      throw new Error("The authoritative TextDocument is no longer open.");
    }
    return document;
  }

  private snapshot(document: vscode.TextDocument): DocumentSnapshot {
    return {
      documentUri: document.uri.toString(),
      documentVersion: document.version,
      text: toProtocolText(document.getText()),
    };
  }

  private rejected(document: vscode.TextDocument, note: string): Promise<DocumentPortResult> {
    return Promise.resolve({
      kind: "rejected",
      snapshot: this.snapshot(document),
      note,
    });
  }
}

interface PendingReplacement {
  readonly kind: "replacement";
  readonly expectedVersion: number;
  readonly targetText: string;
  readonly causalId: string;
  applyEditSettled: boolean;
}

interface PendingSetEndOfLine {
  readonly kind: "set-eol";
  readonly expectedVersion: number;
  readonly targetText: string;
  readonly eol: vscode.EndOfLine;
  readonly causalId: string;
  applyEditSettled: boolean;
}

type PendingDocumentChange = PendingReplacement | PendingSetEndOfLine;

function saveFailureNote(saved: boolean, clean: boolean, diskMatches: boolean): string {
  if (!clean) {
    return saved
      ? "VS Code reported Save success, but the document is still dirty."
      : "VS Code did not save the dirty document.";
  }
  return diskMatches
    ? "VS Code save result was inconsistent with the verified disk state."
    : "The document is clean, but disk text differs from the authoritative TextDocument.";
}

function isActiveCustomEditorDocument(documentUri: string): boolean {
  const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  return input instanceof vscode.TabInputCustom && input.uri.toString() === documentUri;
}

function fullDocumentRange(document: vscode.TextDocument): vscode.Range {
  const lastLine = document.lineAt(document.lineCount - 1);
  return new vscode.Range(0, 0, lastLine.lineNumber, lastLine.text.length);
}

/**
 * CodeMirror's document model uses LF line separators. The synchronization
 * protocol deliberately uses that same canonical representation so exact
 * expected-result checks do not compare a CodeMirror LF string with VS Code's
 * CRLF projection of the same edit.
 */
function toProtocolText(text: string): string {
  return text.replaceAll("\r\n", "\n");
}

function toDocumentText(text: string, eol: vscode.EndOfLine): string {
  return eol === vscode.EndOfLine.CRLF ? text.replaceAll("\n", "\r\n") : text;
}

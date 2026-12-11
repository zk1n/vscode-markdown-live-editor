import * as vscode from "vscode";
import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { boundedDocumentText } from "./fileSource.js";
import { WorkspaceMatcher } from "./matcher.js";
import { sourceFingerprint } from "./searchSnapshot.js";
import {
  resolveSearchResultFile,
  type WorkspaceQuery,
  type SearchFileResult,
} from "./searchWorkspace.js";

const SCHEME = "live-workspace-search-preview";

export class WorkspaceReplacePreview
  implements vscode.TextDocumentContentProvider, vscode.Disposable
{
  private readonly contents = new Map<string, string>();
  private readonly order: string[][] = [];
  private readonly registration: vscode.Disposable;

  constructor(
    private readonly workerPath: string,
    private readonly scheme = SCHEME,
  ) {
    this.registration = vscode.workspace.registerTextDocumentContentProvider(this.scheme, this);
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.contents.get(uri.toString()) ?? "";
  }

  async open(
    file: SearchFileResult,
    query: WorkspaceQuery,
    replacement: string,
    preserveCase: boolean,
    signal: AbortSignal,
  ): Promise<boolean> {
    const matcher = new WorkspaceMatcher(this.workerPath);
    try {
      signal.throwIfAborted();
      if (!query.openOnly && (await resolveSearchResultFile(file)) === undefined) return false;
      signal.throwIfAborted();
      const document = await vscode.workspace.openTextDocument(file.uri);
      if (!query.openOnly && (await resolveSearchResultFile(file)) === undefined) return false;
      const version = document.version;
      const text = boundedDocumentText(document);
      if (text === undefined || sourceFingerprint(text) !== file.fingerprint) return false;
      // Require precisely the displayed hits. A preview must not silently include
      // more matches than the search showed when it reached its result limit.
      const planned = await matcher.preview(
        {
          source: text,
          preview: {
            options: { ...query, replace: replacement },
            preserveCase,
            selected: file.hits,
          },
        },
        signal,
      );
      signal.throwIfAborted();
      if (document.version !== version || document.isClosed || planned.kind !== "preview")
        return false;
      const previewColumn = this.previewColumn();
      if (previewColumn === undefined) return false;
      const token = randomUUID();
      const name = posix.basename(file.uri.path);
      const before = vscode.Uri.from({
        scheme: this.scheme,
        path: "/" + token + "/before/" + name,
      });
      const after = vscode.Uri.from({ scheme: this.scheme, path: "/" + token + "/after/" + name });
      const beforeKey = before.toString();
      const afterKey = after.toString();
      this.contents.set(beforeKey, text.replace(/\r\n?/gu, "\n"));
      this.contents.set(afterKey, planned.afterLf);
      this.order.push([beforeKey, afterKey]);
      if (this.order.length > 2) {
        for (const key of this.order.shift() ?? []) this.contents.delete(key);
      }
      await vscode.commands.executeCommand(
        "vscode.diff",
        before,
        after,
        vscode.l10n.t("{0}: Replace Preview", name),
        { preview: true, viewColumn: previewColumn, preserveFocus: true },
      );
      return true;
    } finally {
      matcher.dispose();
    }
  }

  private previewColumn(): vscode.ViewColumn | undefined {
    const { all } = vscode.window.tabGroups;
    const group =
      all.find(({ activeTab }) => {
        const input = activeTab?.input;
        return input instanceof vscode.TabInputTextDiff && input.modified.scheme === this.scheme;
      }) ?? all.find(({ tabs }) => tabs.length === 0);
    if (group) return group.viewColumn;
    // Beside can reuse an occupied group, hiding a Live controller needed for
    // this replacement (including other files in Replace All). Use a new column.
    const last: vscode.ViewColumn = Math.max(0, ...all.map(({ viewColumn }) => viewColumn));
    return last < vscode.ViewColumn.Nine ? last + 1 : undefined;
  }

  dispose(): void {
    this.registration.dispose();
    this.contents.clear();
    this.order.length = 0;
  }
}

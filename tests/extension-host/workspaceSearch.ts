import { WorkspaceReplacePreview } from "../../src/extension/workspaceSearch/WorkspaceReplacePreview.js";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import {
  searchWorkspace,
  type SearchFileResult,
} from "../../src/extension/workspaceSearch/searchWorkspace.js";

export async function verifyWorkspaceSearch(
  workspace: vscode.Uri,
  extension: vscode.Uri,
): Promise<void> {
  const prefix = "live-search-test-" + randomUUID();
  const directory = vscode.Uri.joinPath(workspace, prefix);
  await vscode.workspace.fs.createDirectory(directory);
  const files = new Map<vscode.Uri, Uint8Array>([
    [vscode.Uri.joinPath(directory, "normal.md"), Buffer.from("first\r\n日本😀 ＮＥＥＤＬＥ\r\n")],
    [vscode.Uri.joinPath(directory, "utf16.txt"), Buffer.from("\uFEFFneedle", "utf16le")],
    [vscode.Uri.joinPath(directory, ".ignore"), Buffer.from("ignored.txt\n")],
    [vscode.Uri.joinPath(directory, "ignored.txt"), Buffer.from("needle")],
    [vscode.Uri.joinPath(directory, "dirty.sql"), Buffer.from("no match on disk")],
    [
      vscode.Uri.joinPath(directory, "binary.dat"),
      Buffer.from([0, 110, 101, 101, 100, 108, 101, 0, 255]),
    ],
  ]);
  const dirty = [...files.keys()].find((uri) => uri.path.endsWith("/dirty.sql"));
  assert.ok(dirty !== undefined);
  try {
    for (const [uri, bytes] of files) await vscode.workspace.fs.writeFile(uri, bytes);
    const document = await vscode.workspace.openTextDocument(dirty);
    const edit = new vscode.WorkspaceEdit();
    edit.insert(dirty, new vscode.Position(0, 0), "needle ");
    assert.equal(await vscode.workspace.applyEdit(edit), true);
    assert.equal(document.isDirty, true);
    const results: SearchFileResult[] = [];
    const binary = vscode.Uri.joinPath(
      extension,
      "dist",
      "search-bin",
      process.platform === "win32" ? "rg.exe" : "rg",
    ).fsPath;
    const worker = vscode.Uri.joinPath(extension, "dist", "workspace-match.cjs").fsPath;
    await searchWorkspace(
      binary,
      worker,
      {
        search: "needle",
        include: "",
        exclude: "",
        caseSensitive: false,
        wholeWord: false,
        regexp: false,
        useIgnore: true,
        openOnly: false,
      },
      new AbortController().signal,
      (result) => {
        if (result.uri.path.includes(prefix)) results.push(result);
      },
    );
    assert.deepEqual(results.map((result) => result.uri.path.split("/").at(-1)).sort(), [
      "dirty.sql",
      "normal.md",
      "utf16.txt",
    ]);
    const markdown = results.find((result) => result.uri.path.endsWith("/normal.md"));
    assert.equal(markdown?.hits[0]?.startLine, 1);
    assert.equal(markdown.hits[0].startColumn, 5);
    assert.equal(document.isDirty, true, "Searching must not save the buffer.");
    assert.deepEqual(
      Buffer.from(await vscode.workspace.fs.readFile(dirty)).toString("utf8"),
      "no match on disk",
    );
    const dirtyResult = results.find((file) => file.uri.toString() === dirty.toString());
    assert.ok(dirtyResult);
    const preview = new WorkspaceReplacePreview(worker, "live-workspace-search-preview-test");
    try {
      const shown = await preview.open(
        dirtyResult,
        {
          search: "needle",
          caseSensitive: false,
          regexp: false,
          wholeWord: false,
          include: "",
          exclude: "",
          useIgnore: true,
          openOnly: false,
        },
        "replacement",
        false,
        new AbortController().signal,
      );
      assert.equal(shown, true);
      const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
      assert.ok(tab?.input instanceof vscode.TabInputTextDiff);
      const left = await vscode.workspace.openTextDocument(tab.input.original);
      const right = await vscode.workspace.openTextDocument(tab.input.modified);
      assert.equal(left.getText(), "needle no match on disk");
      assert.equal(right.getText(), "replacement no match on disk");
      assert.equal(document.getText(), "needle no match on disk");
      assert.equal(document.isDirty, true);
      await vscode.window.tabGroups.close(tab);
    } finally {
      preview.dispose();
    }
    const opened = await vscode.window.showTextDocument(document);
    await vscode.commands.executeCommand("workbench.action.files.revert");
    assert.equal(opened.document.isDirty, false);
    await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
    console.log(
      "Workspace search: CRLF, full-width Japanese context, UTF-16, ignore, binary, and unsaved text passed.",
    );
  } finally {
    for (const uri of files.keys()) await deleteFixture(uri);
    await vscode.workspace.fs.delete(directory);
  }
}

async function deleteFixture(uri: vscode.Uri): Promise<void> {
  try {
    await vscode.workspace.fs.delete(uri);
  } catch (error) {
    if (!(error instanceof vscode.FileSystemError) || error.code !== "FileNotFound") throw error;
  }
}

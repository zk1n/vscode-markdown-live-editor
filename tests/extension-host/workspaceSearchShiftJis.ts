import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import { replaceWorkspaceMatches } from "../../src/extension/workspaceSearch/WorkspaceReplaceService.js";
import { WorkspaceReplacePreview } from "../../src/extension/workspaceSearch/WorkspaceReplacePreview.js";
import {
  searchWorkspace,
  type SearchFileResult,
} from "../../src/extension/workspaceSearch/searchWorkspace.js";

// These constants are VSC's Windows-31J/CP932 byte representation, not UTF-8.
// The exact-byte comparison checks both the encoding and preservation of CRLF.
const BEFORE_BYTES =
  "2320914f927582ab0d0a8b8c96bc8fcc82c682a982c80d0a8b8c96bc8fcc82f095db82c20d0a969694f60d0a";
const AFTER_BYTES =
  "2320914f927582ab0d0a905696bc8fcc82c682a982c80d0a8b8c96bc8fcc82f095db82c20d0a969694f60d0a";
const SOURCE = "# 前置き\r\n旧名称とかな\r\n旧名称を保つ\r\n末尾\r\n";
const REPLACEMENT = "新名称";
const EXPECTED = SOURCE.replace("旧名称", REPLACEMENT);

export async function verifyWorkspaceSearchShiftJis(
  workspace: vscode.Uri,
  extension: vscode.Uri,
): Promise<void> {
  const name = `live-search-cp932-${randomUUID()}`;
  const uri = vscode.Uri.joinPath(workspace, `${name}.md`);
  const freshUri = vscode.Uri.joinPath(workspace, `${name}-reopened.md`);
  const settings = vscode.workspace.getConfiguration("files", uri);
  const scope = vscode.ConfigurationTarget.Workspace;
  const previous = {
    encoding: settings.inspect<string>("encoding")?.workspaceValue,
    autoGuessEncoding: settings.inspect<boolean>("autoGuessEncoding")?.workspaceValue,
    autoSave: settings.inspect<string>("autoSave")?.workspaceValue,
  };
  const worker = vscode.Uri.joinPath(extension, "dist", "workspace-match.cjs").fsPath;
  const rg = vscode.Uri.joinPath(
    extension,
    "dist",
    "search-bin",
    process.platform === "win32" ? "rg.exe" : "rg",
  ).fsPath;
  const query = {
    search: "旧名称",
    include: `**/${name}.md`,
    exclude: "",
    caseSensitive: true,
    wholeWord: false,
    regexp: false,
    useIgnore: true,
    openOnly: false,
  };
  const signal = new AbortController().signal;
  const readHex = async (): Promise<string> =>
    Buffer.from(await vscode.workspace.fs.readFile(uri)).toString("hex");
  const preview = new WorkspaceReplacePreview(worker, "live-workspace-search-cp932-test");
  let diffTab: vscode.Tab | undefined;
  const errors: unknown[] = [];
  try {
    await settings.update("encoding", "shiftjis", scope);
    await settings.update("autoGuessEncoding", false, scope);
    await settings.update("autoSave", "off", scope);
    await vscode.workspace.fs.writeFile(uri, Buffer.from(BEFORE_BYTES, "hex"));

    assert.ok(!vscode.workspace.textDocuments.some((doc) => doc.uri.toString() === uri.toString()));
    const results: SearchFileResult[] = [];
    await searchWorkspace(rg, worker, query, signal, (result) => results.push(result));
    assert.equal(results.length, 1);
    const file = results[0];
    assert.ok(file);
    assert.deepEqual(
      file.hits.map(({ startLine, startColumn, endColumn }) => [startLine, startColumn, endColumn]),
      [
        [1, 0, 3],
        [2, 0, 3],
      ],
    );
    assert.equal(await readHex(), BEFORE_BYTES);

    assert.equal(await preview.open(file, query, REPLACEMENT, false, signal), true);
    diffTab = vscode.window.tabGroups.all
      .flatMap((group) => group.tabs)
      .find(
        ({ input }) =>
          input instanceof vscode.TabInputTextDiff &&
          input.modified.scheme === "live-workspace-search-cp932-test",
      );
    assert.ok(diffTab?.input instanceof vscode.TabInputTextDiff);
    const left = await vscode.workspace.openTextDocument(diffTab.input.original);
    const right = await vscode.workspace.openTextDocument(diffTab.input.modified);
    assert.equal(left.getText(), SOURCE.replaceAll("\r\n", "\n"));
    assert.equal(
      right.getText(),
      SOURCE.replaceAll("旧名称", REPLACEMENT).replaceAll("\r\n", "\n"),
    );
    const document = await vscode.workspace.openTextDocument(uri);
    assert.equal(document.getText(), SOURCE);
    assert.equal(document.isDirty, false);
    assert.equal(await readHex(), BEFORE_BYTES);
    await vscode.window.tabGroups.close(diffTab);
    diffTab = undefined;

    const first = file.hits[0];
    assert.ok(first);
    const applied = await replaceWorkspaceMatches(
      worker,
      [{ file, hits: [first] }],
      query,
      REPLACEMENT,
      false,
      signal,
    );
    assert.deepEqual(applied, { outcome: "ok", applied: 1, skipped: 0 });
    assert.equal(document.getText(), EXPECTED);
    assert.equal(document.eol, vscode.EndOfLine.CRLF);
    assert.equal(document.isDirty, true);
    assert.equal(await readHex(), BEFORE_BYTES);
    assert.equal(await document.save(), true);
    assert.equal(document.isDirty, false);
    assert.equal(await readHex(), AFTER_BYTES);

    // VS Code can retain the original text model even after closing its editor.
    // Open the exact persisted bytes at a fresh URI, not the cached buffer.
    await vscode.workspace.fs.copy(uri, freshUri);
    const reopened = await vscode.workspace.openTextDocument(freshUri);
    assert.equal(reopened.getText(), EXPECTED);
    assert.equal(reopened.eol, vscode.EndOfLine.CRLF);
    assert.equal(reopened.isDirty, false);
    console.log(
      "Workspace search: CP932/CRLF disk search, preview, replace, save and fresh read passed.",
    );
  } catch (error) {
    errors.push(error);
  }
  // Restore these settings in order: they share a workspace settings file.
  // One failed cleanup step must not hide the test error or stop the next step.
  const cleanup = [
    async () => {
      if (diffTab !== undefined) await vscode.window.tabGroups.close(diffTab);
    },
    () => {
      preview.dispose();
      return Promise.resolve();
    },
    () => settings.update("encoding", previous.encoding, scope),
    () => settings.update("autoGuessEncoding", previous.autoGuessEncoding, scope),
    () => settings.update("autoSave", previous.autoSave, scope),
    () => deleteFixture(uri),
    () => deleteFixture(freshUri),
  ];
  for (const step of cleanup) {
    try {
      await step();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0)
    throw new AggregateError(errors, "CP932 regression or fixture cleanup failed");
}

async function deleteFixture(uri: vscode.Uri): Promise<void> {
  try {
    await vscode.workspace.fs.delete(uri);
  } catch (error) {
    if (!(error instanceof vscode.FileSystemError) || error.code !== "FileNotFound") throw error;
  }
}

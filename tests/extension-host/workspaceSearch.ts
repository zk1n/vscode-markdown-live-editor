import { replaceWorkspaceMatches } from "../../src/extension/workspaceSearch/WorkspaceReplaceService.js";
import { WorkspaceReplacePreview } from "../../src/extension/workspaceSearch/WorkspaceReplacePreview.js";
import assert from "node:assert/strict";
import { link } from "node:fs/promises";
import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import { BoundedDiagnosticLog } from "../../src/core/diagnostics/diagnosticLog.js";
import { DocumentSyncCoordinator } from "../../src/core/sync/documentSyncCoordinator.js";
import { MarkdownEditorProvider } from "../../src/extension/editor/MarkdownEditorProvider.js";
import { NativeSearchBridge } from "../../src/extension/editor/NativeSearchBridge.js";
import { createDocumentChangeHandler } from "../../src/extension/extension.js";
import { VscodeDocumentPort } from "../../src/extension/sync/VscodeDocumentPort.js";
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
  const secondName = `live-batch-${randomUUID()}.md`;
  const secondUri = vscode.Uri.joinPath(directory, secondName);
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
    const rightSource = await vscode.workspace.openTextDocument(
      vscode.Uri.joinPath(directory, "ignored.txt"),
    );
    const leftSource = await vscode.workspace.openTextDocument(
      vscode.Uri.joinPath(directory, "normal.md"),
    );
    await vscode.window.showTextDocument(rightSource, {
      viewColumn: vscode.ViewColumn.Two,
      preview: false,
    });
    const occupiedRight = vscode.window.tabGroups.all.find(
      ({ viewColumn }) => viewColumn === vscode.ViewColumn.Two,
    )?.activeTab;
    await vscode.window.showTextDocument(leftSource, {
      viewColumn: vscode.ViewColumn.One,
      preview: false,
    });
    const occupiedLeft = vscode.window.tabGroups.all.find(
      ({ viewColumn }) => viewColumn === vscode.ViewColumn.One,
    )?.activeTab;
    assert.ok(occupiedLeft);
    assert.ok(occupiedRight);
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
      const tab = vscode.window.tabGroups.all
        .flatMap((group) => group.tabs)
        .find(
          ({ input }) =>
            input instanceof vscode.TabInputTextDiff &&
            input.modified.scheme === "live-workspace-search-preview-test",
        );
      assert.ok(tab?.input instanceof vscode.TabInputTextDiff);
      assert.notEqual(
        tab.group.viewColumn,
        occupiedLeft.group.viewColumn,
        "Preview may not cover the first visible file",
      );
      assert.notEqual(
        tab.group.viewColumn,
        occupiedRight.group.viewColumn,
        "Preview may not hide another visible file",
      );
      const leftInput = vscode.window.tabGroups.all.find(
        ({ viewColumn }) => viewColumn === occupiedLeft.group.viewColumn,
      )?.activeTab?.input;
      const rightInput = vscode.window.tabGroups.all.find(
        ({ viewColumn }) => viewColumn === occupiedRight.group.viewColumn,
      )?.activeTab?.input;
      assert.ok(leftInput instanceof vscode.TabInputText);
      assert.ok(rightInput instanceof vscode.TabInputText);
      assert.equal(leftInput.uri.toString(), leftSource.uri.toString());
      assert.equal(rightInput.uri.toString(), rightSource.uri.toString());
      const left = await vscode.workspace.openTextDocument(tab.input.original);
      const right = await vscode.workspace.openTextDocument(tab.input.modified);
      assert.equal(left.getText(), "needle no match on disk");
      assert.equal(right.getText(), "replacement no match on disk");
      assert.equal(document.getText(), "needle no match on disk");
      assert.equal(document.isDirty, true);
      await vscode.window.tabGroups.close(tab);
    } finally {
      preview.dispose();
      const sources = vscode.window.tabGroups.all
        .flatMap(({ tabs }) => tabs)
        .filter(
          ({ input }) =>
            input instanceof vscode.TabInputText &&
            (input.uri.toString() === leftSource.uri.toString() ||
              input.uri.toString() === rightSource.uri.toString()),
        );
      if (sources.length) await vscode.window.tabGroups.close(sources);
    }

    const replaceQuery = {
      search: "needle",
      include: "",
      exclude: "",
      caseSensitive: false,
      wholeWord: false,
      regexp: false,
      useIgnore: true,
      openOnly: false,
    };
    const result = await replaceWorkspaceMatches(
      worker,
      [{ file: dirtyResult, hits: dirtyResult.hits }],
      replaceQuery,
      "replaced",
      false,
      new AbortController().signal,
    );
    assert.deepEqual(result, { outcome: "ok", applied: 1, skipped: 0 });
    assert.equal(document.getText(), "replaced no match on disk");
    assert.equal(document.isDirty, true);
    assert.equal(
      Buffer.from(await vscode.workspace.fs.readFile(dirty)).toString("utf8"),
      "no match on disk",
    );
    const stale = await replaceWorkspaceMatches(
      worker,
      [{ file: dirtyResult, hits: dirtyResult.hits }],
      replaceQuery,
      "wrong",
      false,
      new AbortController().signal,
    );
    assert.deepEqual(stale, { outcome: "ok", applied: 0, skipped: 1 });
    await vscode.window.showTextDocument(document);
    await vscode.commands.executeCommand("undo");
    assert.equal(document.getText(), "needle no match on disk");

    const alias = vscode.Uri.joinPath(directory, "dirty-alias.sql");
    await link(dirty.fsPath, alias.fsPath);
    files.set(alias, Buffer.of());
    const aliasResults: SearchFileResult[] = [];
    const aliasQuery = {
      ...replaceQuery,
      search: "no match on disk",
      include: "**/dirty-alias.sql",
    };
    await searchWorkspace(binary, worker, aliasQuery, new AbortController().signal, (file) => {
      if (file.uri.toString() === alias.toString()) aliasResults.push(file);
    });
    const aliasResult = aliasResults[0];
    assert.ok(aliasResult);
    const aliasWrite = await replaceWorkspaceMatches(
      worker,
      [{ file: aliasResult, hits: aliasResult.hits }],
      aliasQuery,
      "should not replace",
      false,
      new AbortController().signal,
    );
    assert.deepEqual(
      aliasWrite,
      { outcome: "ok", applied: 0, skipped: 1 },
      "dirty normal-editor alias must block writes",
    );
    assert.equal(document.getText(), "needle no match on disk");
    assert.equal(
      Buffer.from(await vscode.workspace.fs.readFile(alias)).toString("utf8"),
      "no match on disk",
    );

    assert.ok(markdown);
    const markdownWrite = await replaceWorkspaceMatches(
      worker,
      [{ file: markdown, hits: markdown.hits }],
      replaceQuery,
      "replaced",
      false,
      new AbortController().signal,
    );
    assert.deepEqual(markdownWrite, { outcome: "ok", applied: 1, skipped: 0 });
    const markdownDoc = await vscode.workspace.openTextDocument(markdown.uri);
    assert.equal(markdownDoc.eol, vscode.EndOfLine.CRLF);
    assert.ok(markdownDoc.getText().includes("replaced\r\n"));
    assert.ok(markdownDoc.isDirty);
    await vscode.window.showTextDocument(markdownDoc);
    await vscode.commands.executeCommand("undo");
    assert.equal(markdownDoc.isDirty, false);
    await vscode.commands.executeCommand("workbench.action.closeActiveEditor");

    await vscode.window.showTextDocument(document);
    await verifyLiveReplacement(markdown, replaceQuery, worker, extension, secondUri, secondName);
    const opened = await vscode.window.showTextDocument(document);
    await vscode.commands.executeCommand("workbench.action.files.revert");
    assert.equal(opened.document.isDirty, false);
    await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
    console.log(
      "Workspace search: CRLF, full-width Japanese context, UTF-16, ignore, binary, and unsaved text passed.",
    );
  } finally {
    for (const uri of files.keys()) await deleteFixture(uri);
    await deleteFixture(secondUri);
    // The runner owns this temporary workspace and removes the directory after VS Code exits.
    // Deleting a watched directory while the extension host is alive can fail on Windows.
  }
}

async function verifyLiveReplacement(
  file: SearchFileResult,
  query: Parameters<typeof replaceWorkspaceMatches>[2],
  worker: string,
  extension: vscode.Uri,
  secondUri: vscode.Uri,
  secondName: string,
): Promise<void> {
  const doc = await vscode.workspace.openTextDocument(file.uri);
  const secondOriginal = "another needle\r\n";
  const firstOriginal = doc.getText();
  const marker = " [prior unsaved edit]";
  const dirtyEdit = new vscode.WorkspaceEdit();
  dirtyEdit.insert(doc.uri, new vscode.Position(0, 0), marker);
  assert.equal(await vscode.workspace.applyEdit(dirtyEdit), true);
  const firstDirty = marker + firstOriginal;
  assert.equal(doc.getText(), firstDirty);
  await vscode.workspace.fs.writeFile(secondUri, Buffer.from(secondOriginal));
  assert.ok(
    !vscode.workspace.textDocuments.some(({ uri }) => uri.toString() === secondUri.toString()),
  );
  const searchResults: SearchFileResult[] = [];
  const binary = vscode.Uri.joinPath(
    extension,
    "dist",
    "search-bin",
    process.platform === "win32" ? "rg.exe" : "rg",
  ).fsPath;
  const filename = file.uri.path.split("/").at(-1);
  assert.ok(filename);
  const batchQuery = { ...query, include: `**/{${filename},${secondName}}` };
  await searchWorkspace(binary, worker, batchQuery, new AbortController().signal, (found) => {
    if (
      found.uri.toString() === file.uri.toString() ||
      found.uri.toString() === secondUri.toString()
    )
      searchResults.push(found);
  });
  assert.equal(searchResults.length, 2);
  assert.ok(searchResults.every(({ hits }) => hits.length === 1));
  const diagnostics = new BoundedDiagnosticLog();
  const port = new VscodeDocumentPort(diagnostics);
  const coordinator = new DocumentSyncCoordinator(port, diagnostics);
  const bridge = new NativeSearchBridge();
  const provider = new MarkdownEditorProvider(coordinator, {
    diagnosticMode: "preview",
    diagnostics,
    webviewScriptPath: vscode.Uri.joinPath(extension, "dist", "webview.js"),
    nativeSearch: bridge,
  });
  const cancel = new vscode.CancellationTokenSource();
  const listener = vscode.workspace.onDidChangeTextDocument(
    createDocumentChangeHandler(port, coordinator, diagnostics),
  );
  const panel = vscode.window.createWebviewPanel(
    "live-workspace-replace-probe",
    "Live Workspace Replace Probe",
    { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
    { enableScripts: true, retainContextWhenHidden: true },
  );
  try {
    await provider.resolveCustomTextEditor(doc, panel, cancel.token);
    const until = Date.now() + 8_000;
    while (!diagnostics.copyText().includes("provider.controller.activated") && Date.now() < until)
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
    assert.ok(
      diagnostics.copyText().includes("provider.controller.activated"),
      "Actual Live webview did not become ready",
    );
    const controllerUris = (): string[] => bridge.replacementSessionUris();
    assert.ok(controllerUris().includes(file.uri.toString()));
    const result = await replaceWorkspaceMatches(
      worker,
      searchResults.map((found) => ({ file: found, hits: found.hits })),
      batchQuery,
      "live-wrote",
      false,
      new AbortController().signal,
      (d, v, signal) => bridge.lockForReplacement(d, v, signal),
      controllerUris,
    );
    assert.deepEqual(
      result,
      { outcome: "ok", applied: 2, skipped: 0 },
      "Live webview did not acknowledge and apply the grouped batch",
    );
    assert.ok(doc.getText().includes("live-wrote\r\n"));
    assert.ok(doc.getText().startsWith(marker));
    const second = await vscode.workspace.openTextDocument(secondUri);
    assert.equal(second.getText(), "another live-wrote\r\n");
    assert.equal(second.isDirty, true);
    assert.deepEqual(
      Buffer.from(await vscode.workspace.fs.readFile(file.uri)),
      Buffer.from(firstOriginal),
    );
    assert.deepEqual(
      Buffer.from(await vscode.workspace.fs.readFile(secondUri)),
      Buffer.from(secondOriginal),
    );
    assert.ok(doc.isDirty);
    const ackUntil = Date.now() + 3_000;
    let nextLease;
    while (nextLease === undefined && Date.now() < ackUntil) {
      // Getting a new lease at the new version requires the real webview to
      // have consumed both the previous unlock and the document update.
      nextLease = await bridge.lockForReplacement(doc, doc.version, new AbortController().signal);
      if (nextLease === undefined) await new Promise<void>((resolve) => setTimeout(resolve, 30));
    }
    assert.ok(nextLease?.valid(), "Live webview did not consume the update and release");
    assert.ok(nextLease);
    nextLease.dispose();
    console.log(
      "Live workspace replace: real controller acknowledged, applied, synchronized, and released.",
    );
  } finally {
    panel.dispose();
    listener.dispose();
    cancel.dispose();
    bridge.dispose();
  }
  await vscode.window.showTextDocument(doc);
  await vscode.commands.executeCommand("undo");
  const second = await vscode.workspace.openTextDocument(secondUri);
  assert.equal(doc.getText(), firstDirty, "Grouped Undo must preserve the earlier unsaved edit");
  assert.equal(second.getText(), secondOriginal, "Grouped Undo must restore the other file too");
  assert.equal(doc.isDirty, true);
  assert.equal(second.isDirty, false);
  assert.deepEqual(
    Buffer.from(await vscode.workspace.fs.readFile(file.uri)),
    Buffer.from(firstOriginal),
  );
  assert.deepEqual(
    Buffer.from(await vscode.workspace.fs.readFile(secondUri)),
    Buffer.from(secondOriginal),
  );
  await vscode.commands.executeCommand("undo");
  assert.equal(doc.getText(), firstOriginal);
  assert.equal(doc.isDirty, false);
  await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
}

async function deleteFixture(uri: vscode.Uri): Promise<void> {
  try {
    await vscode.workspace.fs.delete(uri);
  } catch (error) {
    if (!(error instanceof vscode.FileSystemError) || error.code !== "FileNotFound") throw error;
  }
}

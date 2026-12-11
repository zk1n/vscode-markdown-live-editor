import assert from "node:assert/strict";
import { symlink, unlink } from "node:fs/promises";
import * as vscode from "vscode";
import { replaceWorkspaceMatches } from "../../src/extension/workspaceSearch/WorkspaceReplaceService.js";
import {
  resolveSearchResultFile,
  searchWorkspace,
  type SearchFileResult,
} from "../../src/extension/workspaceSearch/searchWorkspace.js";

export async function verifyWorkspaceSearch(extensionUri: vscode.Uri): Promise<void> {
  const [first, second] = vscode.workspace.workspaceFolders ?? [];
  assert.ok(first && second);
  const external = vscode.Uri.joinPath(first.uri, "..", "outside-search-fixture");
  const uri = (root: vscode.Uri, name: string): vscode.Uri => vscode.Uri.joinPath(root, name);
  const write = (root: vscode.Uri, name: string, text: string): Thenable<void> =>
    vscode.workspace.fs.writeFile(uri(root, name), new TextEncoder().encode(text));
  const needle = "v02-scope-probe-needle";
  await vscode.workspace.fs.createDirectory(external);
  await vscode.workspace.fs.createDirectory(uri(first.uri, "nested"));
  await vscode.workspace.fs.createDirectory(uri(second.uri, "nested"));
  await Promise.all([
    write(first.uri, ".ignore", "ignored.md\n"),
    write(first.uri, "ignored.md", needle),
    write(first.uri, "paired.md", needle),
    write(first.uri, ".draft.md", needle),
    write(first.uri, ".draft.ts", "nonmatch"),
    write(first.uri, "paired.ts", "nonmatch"),
    write(first.uri, "lone.md", needle),
    write(first.uri, "nested/scoped.md", needle),
    write(second.uri, "nested/scoped.md", needle),
    write(second.uri, "paired.md", needle),
    write(second.uri, "paired.ts", "nonmatch"),
    write(external, "target.md", needle),
  ]);
  const logical = uri(first.uri, "outside-link");
  await symlink(external.fsPath, logical.fsPath, process.platform === "win32" ? "junction" : "dir");

  const searchConfig = vscode.workspace.getConfiguration("search", first.uri);
  const originalExcludes = searchConfig.inspect("exclude")?.workspaceFolderValue;
  const originalFollow = searchConfig.inspect("followSymlinks")?.workspaceValue;
  await searchConfig.update(
    "exclude",
    { "**/*.md": { when: "$(basename).ts" } },
    vscode.ConfigurationTarget.WorkspaceFolder,
  );
  const binary = uri(
    extensionUri,
    "dist/search-bin/" + (process.platform === "win32" ? "rg.exe" : "rg"),
  ).fsPath;
  const worker = uri(extensionUri, "dist/workspace-match.cjs").fsPath;
  const query = {
    search: needle,
    caseSensitive: true,
    wholeWord: false,
    regexp: false,
    include: "",
    exclude: "",
    useIgnore: true,
    openOnly: false,
  };
  const signal = new AbortController().signal;
  async function find(overrides: Partial<typeof query> = {}): Promise<SearchFileResult[]> {
    const hits: SearchFileResult[] = [];
    const summary = await searchWorkspace(
      binary,
      worker,
      { ...query, ...overrides },
      signal,
      (file) => hits.push(file),
    );
    assert.equal(summary.invalid, false);
    assert.equal(summary.count, hits.length);
    return hits;
  }
  const labels = (files: readonly SearchFileResult[]): string[] =>
    files.map(({ label }) => label).sort();

  try {
    await searchConfig.update("followSymlinks", false, vscode.ConfigurationTarget.Workspace);
    assert.deepEqual(labels(await find()), [
      "first/lone.md",
      "first/nested/scoped.md",
      "second/nested/scoped.md",
      "second/paired.md",
    ]);
    assert.deepEqual(labels(await find({ include: "./second/nested" })), [
      "second/nested/scoped.md",
    ]);
    assert.deepEqual(labels(await find({ useIgnore: false })), [
      "first/.draft.md",
      "first/ignored.md",
      "first/lone.md",
      "first/nested/scoped.md",
      "first/paired.md",
      "second/nested/scoped.md",
      "second/paired.md",
    ]);
    await searchConfig.update("followSymlinks", true, vscode.ConfigurationTarget.Workspace);
    const loop = uri(first.uri, "loop");
    await symlink(first.uri.fsPath, loop.fsPath, process.platform === "win32" ? "junction" : "dir");
    const resultsWithLoop = await find().finally(() => unlink(loop.fsPath));
    const linked = resultsWithLoop.find(({ label }) => label === "first/outside-link/target.md");
    assert.ok(linked);
    assert.equal(linked.uri.toString(), uri(logical, "target.md").toString());
    assert.ok(await resolveSearchResultFile(linked));

    await searchConfig.update("followSymlinks", false, vscode.ConfigurationTarget.Workspace);
    assert.equal(await resolveSearchResultFile(linked), undefined);
    assert.equal(
      (
        await replaceWorkspaceMatches(
          worker,
          [{ file: linked, hits: linked.hits }],
          query,
          "changed",
          false,
          signal,
        )
      ).applied,
      0,
    );
    await searchConfig.update("followSymlinks", true, vscode.ConfigurationTarget.Workspace);

    const replaced = await replaceWorkspaceMatches(
      worker,
      [{ file: linked, hits: linked.hits }],
      query,
      "changed",
      false,
      signal,
    );
    assert.deepEqual(replaced, { outcome: "ok", applied: 1, skipped: 0 });
    const document = await vscode.workspace.openTextDocument(linked.uri);
    assert.equal(document.getText(), "changed");
    const externalTarget = uri(external, "target.md");
    assert.equal(
      new TextDecoder().decode(await vscode.workspace.fs.readFile(externalTarget)),
      needle,
    );
    assert.equal(await document.save(), true);
    assert.equal(
      new TextDecoder().decode(await vscode.workspace.fs.readFile(externalTarget)),
      "changed",
    );
    // A matching link path must not silently resolve to a different physical target.
    const alternate = uri(external, ".." + "/alternate-search-fixture");
    await vscode.workspace.fs.createDirectory(alternate);
    await write(alternate, "target.md", needle);
    await unlink(logical.fsPath);
    await symlink(
      alternate.fsPath,
      logical.fsPath,
      process.platform === "win32" ? "junction" : "dir",
    );
    assert.equal(await resolveSearchResultFile(linked), undefined);
    const staleReplace = await replaceWorkspaceMatches(
      worker,
      [{ file: linked, hits: linked.hits }],
      query,
      "must not apply",
      false,
      signal,
    );
    assert.equal(staleReplace.applied, 0);
    assert.equal(
      new TextDecoder().decode(await vscode.workspace.fs.readFile(uri(alternate, "target.md"))),
      needle,
    );
    console.log("V02_WORKSPACE_SEARCH_PASS multi-root/sibling/ignore/symlink/safe-replace");
  } finally {
    await unlink(logical.fsPath).catch(() => undefined);
    await searchConfig.update(
      "exclude",
      originalExcludes,
      vscode.ConfigurationTarget.WorkspaceFolder,
    );
    await searchConfig.update(
      "followSymlinks",
      originalFollow,
      vscode.ConfigurationTarget.Workspace,
    );
  }
}

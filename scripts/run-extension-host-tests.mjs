import { cp, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runTests } from "@vscode/test-electron";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const executablePath = process.env.VSCODE_TEST_EXECUTABLE;
const version = process.env.VSCODE_TEST_VERSION ?? "1.120.0";
const u4Links = process.argv.includes("--u4-links");
const testBundle = process.argv.includes("--v02") || u4Links ? "v02.cjs" : "index.cjs";

const userDataDirectory = await mkdtemp(
  path.join(os.tmpdir(), "markdown-live-editor-vscode-test-"),
);
const fixtureWorkspace = path.join(userDataDirectory, "workspace-fixtures");
let developmentPath = projectRoot;
let workspaceToOpen = fixtureWorkspace;

try {
  await mkdir(fixtureWorkspace);
  if (process.argv.includes("--v02") || u4Links) {
    // VS Code requires a contribution as well as runtime provider registration.
    // Stage test IDs with the exact runtime payload, never into the shipped manifest.
    developmentPath = path.join(userDataDirectory, "test-extension");
    const manifest = JSON.parse(await readFile(path.join(projectRoot, "package.json"), "utf8"));
    for (const viewType of [
      "vscodeMarkdownLiveEditor.v02WebviewFindWidgetProbe",
      "vscodeMarkdownLiveEditor.v02ImageLifecycle",
      "vscodeMarkdownLiveEditor.v02Interaction",
      "vscodeMarkdownLiveEditor.u4LinkProbe",
    ])
      manifest.contributes.customEditors.push({
        viewType,
        displayName: viewType,
        selector: [{ filenamePattern: "*.md" }],
        priority: "option",
      });
    await mkdir(developmentPath, { recursive: true });
    await writeFile(path.join(developmentPath, "package.json"), JSON.stringify(manifest));
    if (u4Links) process.env["U4_LINKS_ONLY"] = "1";
    for (const file of [
      "dist/extension.cjs",
      "dist/workspace-search.svg",
      "dist/webview.js",
      "dist/interaction-probe.js",
      "dist/u4-link-probe.js",
      "package.nls.json",
      "package.nls.ja.json",
      "l10n/bundle.l10n.json",
      "l10n/bundle.l10n.ja.json",
      "tests/fixtures/v02-review/assets/example.png",
    ]) {
      const target = path.join(developmentPath, file);
      await mkdir(path.dirname(target), { recursive: true });
      await copyFile(path.join(projectRoot, file), target);
    }
  }
  if (process.argv.includes("--v02")) {
    process.env["V02_WORKSPACE_SEARCH_TEST"] = "1";
    const second = path.join(userDataDirectory, "second-root");
    await mkdir(second);
    workspaceToOpen = path.join(userDataDirectory, "test.code-workspace");
    await writeFile(
      workspaceToOpen,
      JSON.stringify({
        folders: [
          { name: "first", path: fixtureWorkspace },
          { name: "second", path: second },
        ],
      }),
    );
    await cp(
      path.join(projectRoot, "dist", "search-bin"),
      path.join(developmentPath, "dist", "search-bin"),
      { recursive: true },
    );
    await copyFile(
      path.join(projectRoot, "dist", "workspace-match.cjs"),
      path.join(developmentPath, "dist", "workspace-match.cjs"),
    );
  }
  const exitCode = await runTests({
    extensionDevelopmentPath: developmentPath,
    extensionTestsPath: path.join(projectRoot, "dist", "extension-host", testBundle),
    version,
    ...(executablePath === undefined ? {} : { vscodeExecutablePath: executablePath }),
    launchArgs: ["--disable-extensions", "--user-data-dir", userDataDirectory, workspaceToOpen],
  });

  if (exitCode !== 0) {
    process.exitCode = exitCode;
  }
} finally {
  await rm(userDataDirectory, { force: true, recursive: true });
}

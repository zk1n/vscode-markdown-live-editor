import { copyFile, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);
const supported = new Set([
  "win32-x64",
  "win32-arm64",
  "darwin-x64",
  "darwin-arm64",
  "linux-x64",
  "linux-arm64",
]);
const target = process.platform + "-" + process.arch;
if (supported.has(target)) {
  const name = process.platform === "win32" ? "rg.exe" : "rg";
  const src = require.resolve("@vscode/ripgrep-" + target + "/bin/" + name);
  await mkdir("dist/search-bin", { recursive: true });
  await copyFile(src, path.join("dist/search-bin", name));
}
await copyFile("src/webview/workspaceSearch.svg", "dist/workspace-search.svg");

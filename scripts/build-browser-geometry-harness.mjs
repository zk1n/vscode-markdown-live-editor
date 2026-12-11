import * as esbuild from "esbuild";
import { readFile } from "node:fs/promises";
import { searchWorkerDefine } from "./search-worker-build.mjs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(scriptDirectory, "..");

await esbuild.build({
  define: {
    ...(await searchWorkerDefine()),
    __WORKSPACE_SEARCH_CSS__: JSON.stringify(
      await readFile(path.join(projectRoot, "src/webview/workspaceSearch.css"), "utf8"),
    ),
  },
  absWorkingDir: projectRoot,
  entryPoints: [path.join(projectRoot, "tests/browser/geometry-harness.ts")],
  bundle: true,
  outfile: path.join(projectRoot, "dist/geometry-harness.js"),
  format: "iife",
  platform: "browser",
  target: "es2022",
  sourcemap: true,
  logLevel: "info",
});

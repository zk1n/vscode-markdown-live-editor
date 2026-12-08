import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ripgrepTargets } from "./locked-ripgrep.mjs";

if (process.platform === "win32")
  throw new Error("Run package:all on a Unix build agent to preserve execute permissions.");

const pack = fileURLToPath(new URL("./package-vsix.mjs", import.meta.url));
for (const target of [undefined, ...Object.keys(ripgrepTargets)]) {
  const result = spawnSync(process.execPath, [pack, ...(target ? ["--target", target] : [])], {
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("VSIX packaging failed for " + (target ?? "generic"));
}

import { mkdtempSync, rmSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSync } from "esbuild";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { WorkspaceMatcher } from "../../src/extension/workspaceSearch/matcher.js";

const job = {
  source: "first\r\nneedle",
  options: { search: "needle", caseSensitive: false, wholeWord: false, regexp: false },
  limit: 5,
};

describe("isolated workspace matching", () => {
  let directory: string;
  let entry: string;
  let matcher: WorkspaceMatcher;
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), "live-editor-workspace-match-"));
    entry = join(directory, "match.cjs");
    buildSync({
      entryPoints: ["src/extension/workspaceSearch/matchWorker.ts"],
      bundle: true,
      platform: "node",
      format: "cjs",
      outfile: entry,
    });
  });
  afterEach(() => {
    matcher.dispose();
  });
  afterAll(() => {
    rmSync(entry, { force: true });
    rmdirSync(directory);
  });

  it("matches sequential jobs in a worker", async () => {
    matcher = new WorkspaceMatcher(entry);
    const { signal } = new AbortController();
    expect(await matcher.match(job, signal)).toMatchObject({
      hits: [{ from: 6, to: 12, startLine: 1 }],
    });
    expect(await matcher.match({ ...job, source: "no match" }, signal)).toEqual({
      hits: [],
      truncated: false,
    });
  });

  it("terminates a timed-out worker and can start a fresh one", async () => {
    matcher = new WorkspaceMatcher(entry);
    const { signal } = new AbortController();
    expect(await matcher.match(job, signal, 0)).toMatchObject({ error: "timeout" });
    expect(await matcher.match(job, signal)).toMatchObject({
      hits: [{ from: 6, to: 12 }],
    });
  });

  it("cancels an active job and ignores an already-aborted request", async () => {
    matcher = new WorkspaceMatcher(entry);
    const controller = new AbortController();
    const reason = new Error("superseded");
    const pending = matcher.match(job, controller.signal);
    const check = expect(pending).rejects.toBe(reason);
    controller.abort(reason);
    await check;
    await expect(matcher.match(job, controller.signal)).rejects.toBe(reason);
    expect(await matcher.match(job, new AbortController().signal)).toMatchObject({
      hits: [{ from: 6, to: 12 }],
    });
  });
});

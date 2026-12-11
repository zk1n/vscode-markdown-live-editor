import { describe, expect, it } from "vitest";
import { normalize, resolve } from "node:path";
import { candidateArgs, candidatePath } from "../../src/extension/workspaceSearch/candidates.js";
import {
  conditionalExcludeSiblings,
  configuredExcludes,
} from "../../src/extension/workspaceSearch/configuredExcludes.js";
import { createPathFilter, splitGlobs } from "../../src/extension/workspaceSearch/pathFilters.js";

describe("workspace file filtering", () => {
  it("splits top-level commas without splitting brace alternatives or bracket groups", () => {
    expect(splitGlobs("src/**/*.{md,txt}, [a,b].ts, docs")).toEqual([
      "src/**/*.{md,txt}",
      "[a,b].ts",
      "docs",
    ]);
  });
  it("allows matching folders or file extensions and excludes a selected subdirectory", () => {
    const accept = createPathFilter({ include: "*.{md,txt}", exclude: "generated, ./scratch" });
    expect(accept("docs/report.md")).toBe(true);
    expect(accept("docs/notes.txt")).toBe(true);
    expect(accept("docs/generated/notes.txt")).toBe(false);
    expect(accept("scratch/notes.txt")).toBe(false);
    expect(accept("docs/scratch/notes.txt")).toBe(true);
    expect(accept("docs/report.sql")).toBe(false);
  });
  it("can select a named workspace root by an anchored path", () => {
    const accept = createPathFilter({ include: "./second/docs", exclude: "" });
    expect(accept("docs/test.md", "first")).toBe(false);
    expect(accept("docs/test.md", "second")).toBe(true);
  });
  it("keeps folder settings literal and lets search.exclude override files.exclude", () => {
    const settings = configuredExcludes(
      { "nested/*.md": true, "**/*.js": { when: "$(basename).ts" }, "**/dist": true },
      { "nested/*.md": false, "**/*.js": { when: "$(basename).tsx" } },
    );
    expect(settings.globs).toEqual(["!**/dist", "!**/dist/**"]);
    expect(conditionalExcludeSiblings("nested/file.test.js", settings.conditional)).toEqual([
      "file.test.tsx",
    ]);
  });
  it("matches hidden directories and files with the same sibling rule", () => {
    const settings = configuredExcludes({}, { "**/*.md": { when: "$(basename).ts" } });
    expect(conditionalExcludeSiblings(".github/notes.md", settings.conditional)).toEqual([
      "notes.ts",
    ]);
    expect(conditionalExcludeSiblings(".draft.md", settings.conditional)).toEqual([".draft.ts"]);
  });
  it("uses an exact sibling name without treating it as a path", () => {
    const settings = configuredExcludes(
      {},
      {
        "source/*.md": { when: "$(basename).txt" },
        "**/*.md": { when: "../$(basename).txt" },
      },
    );
    expect(conditionalExcludeSiblings("source/file$&.md", settings.conditional)).toEqual([
      "file$&.txt",
    ]);
    expect(conditionalExcludeSiblings("nested/source/file.md", settings.conditional)).toEqual([]);
  });
  it("never lets a candidate path escape the enumerated lexical root", () => {
    const root = resolve("source");
    expect(candidatePath(root, "../outside")).toBeUndefined();
    expect(candidatePath(root, resolve("outside"))).toBeUndefined();
    expect(candidatePath(root, ".")).toBeUndefined();
    expect(candidatePath(root, "inside/test.md")).toBe(normalize(resolve(root, "inside/test.md")));
  });
  it("disables user rg config and passes the glob as one argument", () => {
    const args = candidateArgs({
      cwd: "",
      follow: true,
      useIgnore: false,
      useParentIgnore: true,
      useGlobalIgnore: true,
      globs: ["!--name space"],
    });
    expect(args).toEqual([
      "--files",
      "--null",
      "--hidden",
      "--no-config",
      "--no-require-git",
      "--follow",
      "--no-ignore",
      "--glob",
      "!--name space",
      "--",
      ".",
    ]);
  });
});

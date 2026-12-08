import { describe, expect, it } from "vitest";
import { normalize, resolve } from "node:path";
import { candidateArgs, candidatePath } from "../../src/extension/workspaceSearch/candidates.js";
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

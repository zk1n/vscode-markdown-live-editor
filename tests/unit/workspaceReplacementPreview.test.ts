import { describe, expect, it } from "vitest";
import { planWorkspaceReplacementPreview } from "../../src/core/search/searchPlan.js";
import { sourceFingerprint } from "../../src/extension/workspaceSearch/searchSnapshot.js";

const options = {
  search: "needle",
  replace: "new",
  caseSensitive: false,
  wholeWord: false,
  regexp: false,
};

describe("workspace replacement preview", () => {
  it("preserves match casing, independently of the source EOL", () => {
    const preview = planWorkspaceReplacementPreview("NEEDLE\r\nNeedle\r\nneedle", {
      options,
      preserveCase: true,
    });
    expect(preview).toMatchObject({
      kind: "preview",
      afterLf: "NEW\nNew\nnew",
      edits: [
        { from: 0, to: 6 },
        { from: 7, to: 13 },
        { from: 14, to: 20 },
      ],
    });
  });
  it("preserves case in corresponding separated words", () => {
    expect(
      planWorkspaceReplacementPreview("LOUD-soft", {
        options: { ...options, search: "loud-soft", replace: "big-NEW" },
        preserveCase: true,
      }),
    ).toMatchObject({ kind: "preview", afterLf: "BIG-new" });
  });
  it("expands captures for an explicitly selected range", () => {
    expect(
      planWorkspaceReplacementPreview("x2 x3", {
        options: { ...options, regexp: true, search: "x(\\d)", replace: "$1-$&-$$" },
        preserveCase: false,
        selected: [{ from: 3, to: 5 }],
      }),
    ).toMatchObject({ kind: "preview", afterLf: "x2 3-x3-$" });
  });
  it("rejects old ranges and refuses truncated or overlarge output", () => {
    expect(
      planWorkspaceReplacementPreview("needle needle", {
        options,
        preserveCase: false,
        selected: [{ from: 2, to: 8 }],
      }),
    ).toEqual({ kind: "rejected", reason: "stale" });
    expect(
      planWorkspaceReplacementPreview("needle needle", {
        options,
        preserveCase: false,
        limit: 1,
      }),
    ).toEqual({ kind: "rejected", reason: "limit" });
    expect(
      planWorkspaceReplacementPreview("x".repeat(99_999), {
        options: { ...options, regexp: true, search: "(x+)", replace: "$1".repeat(101) },
        preserveCase: false,
      }),
    ).toEqual({ kind: "rejected", reason: "limit" });
  });
});

describe("workspace search match identity", () => {
  it("ignores EOL representation but not edits before the displayed match", () => {
    expect(sourceFingerprint("日本😀\r\nneedle")).toEqual(sourceFingerprint("日本😀\nneedle"));
    expect(sourceFingerprint("needle\nneedle\nneedle")).not.toEqual(
      sourceFingerprint("other\nneedle\nneedle"),
    );
  });
});

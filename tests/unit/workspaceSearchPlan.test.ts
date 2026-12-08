import { describe, expect, it } from "vitest";
import { planWorkspaceFileSearch } from "../../src/core/search/searchPlan.js";

const defaults = { search: "needle", caseSensitive: false, regexp: false, wholeWord: false };

describe("workspace source match planning", () => {
  it("maps CRLF, Japanese, and surrogate pairs to LF offsets and UTF-16 columns", () => {
    const result = planWorkspaceFileSearch("first\r\n🪐日本 needle\r\nlast", defaults, 5);
    expect(result).toEqual({
      hits: [
        {
          from: 11,
          to: 17,
          startLine: 1,
          startColumn: 5,
          endLine: 1,
          endColumn: 11,
          preview: "🪐日本 needle",
          previewColumn: 0,
        },
      ],
      truncated: false,
    });
  });

  it("preserves CodeMirror normalization that an rg -F prefilter would discard", () => {
    const result = planWorkspaceFileSearch("ｎｅｅｄｌｅ", defaults, 1);
    expect(result.hits).toHaveLength(1);
    expect(result.truncated).toBe(false);
  });

  it("keeps a bounded result prefix without treating exactly the limit as truncated", () => {
    expect(planWorkspaceFileSearch("needle needle", defaults, 2).truncated).toBe(false);
    expect(planWorkspaceFileSearch("needle needle", defaults, 1)).toMatchObject({
      truncated: true,
      hits: [{ from: 0, to: 6 }],
    });
  });

  it("preserves multiline regex coordinates and bounds a long-line preview", () => {
    const result = planWorkspaceFileSearch(
      "x".repeat(1000) + "needle\r\nnext",
      {
        ...defaults,
        regexp: true,
        search: "needle\\nnext",
      },
      5,
    );
    expect(result.hits[0]).toMatchObject({
      startColumn: 1000,
      endLine: 1,
      endColumn: 4,
      previewColumn: 960,
    });
    expect(result.hits[0]?.preview.length).toBeLessThanOrEqual(160);
  });
});

import { EditorState } from "@codemirror/state";
import { expect, it } from "vitest";
import { planWorkspaceFileSearch } from "../../src/core/search/searchPlan.js";
import {
  clearWorkspaceSearchReveal,
  revealSearchMatch,
  searchReveal,
} from "../../src/webview/livePreview/searchReveal.js";
import {
  setWorkspaceSearchHighlights,
  workspaceHighlights,
} from "../../src/webview/search/floatingSearch.js";

it("marks all nonempty workspace matches without editing or selecting text; clears stale marks", () => {
  const original = EditorState.create({ doc: "word word", extensions: workspaceHighlights });
  const marked = original.update({
    effects: setWorkspaceSearchHighlights.of([
      { from: 0, to: 4 },
      { from: 5, to: 9 },
      { from: 9, to: 9 },
    ]),
  }).state;
  expect(marked.field(workspaceHighlights).size).toBe(2);
  expect(marked.doc.toString()).toBe(original.doc.toString());
  expect(marked.selection.eq(original.selection)).toBe(true);
  expect(
    marked.update({ changes: { from: 0, insert: "x" } }).state.field(workspaceHighlights).size,
  ).toBe(0);
  expect(
    marked.update({ effects: setWorkspaceSearchHighlights.of([]) }).state.field(workspaceHighlights)
      .size,
  ).toBe(0);
});

it("uses CodeMirror UTF-16/LF offsets across CRLF, emoji and Japanese, exactly as the Live editor does", () => {
  const doc = "日本語😀\r\n前needle\r\n後needle";
  const hits = planWorkspaceFileSearch(
    doc,
    { search: "needle", regexp: false, caseSensitive: true, wholeWord: false },
    10,
  ).hits;
  const state = EditorState.create({ doc, extensions: workspaceHighlights });
  expect(hits).toHaveLength(2);
  expect(hits.map((x) => state.doc.sliceString(x.from, x.to))).toEqual(["needle", "needle"]);
  expect(hits.map((x) => [x.startLine, x.startColumn])).toEqual([
    [1, 1],
    [2, 1],
  ]);
});

it("clearing workspace selection does not clear a document-local search reveal", () => {
  const original = EditorState.create({ doc: "word word", extensions: searchReveal });
  const workspace = original.update({
    effects: revealSearchMatch.of({ from: 0, to: 4, workspace: true }),
  }).state;
  expect(
    workspace.update({ effects: clearWorkspaceSearchReveal.of(null) }).state.field(searchReveal),
  ).toBeUndefined();
  const local = workspace.update({ effects: revealSearchMatch.of({ from: 5, to: 9 }) }).state;
  expect(
    local.update({ effects: clearWorkspaceSearchReveal.of(null) }).state.field(searchReveal),
  ).toEqual({ from: 5, to: 9 });
});

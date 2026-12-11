import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { expect, it } from "vitest";
import { planWorkspaceFileSearch } from "../../src/core/search/searchPlan.js";
import {
  clearWorkspaceSearchReveal,
  demoteWorkspaceSearchReveal,
  revealSearchMatch,
  searchReveal,
} from "../../src/webview/livePreview/searchReveal.js";
import {
  setWorkspaceSearchHighlights,
  workspaceFindSelection,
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

it("paints the current workspace hit once and retains its editable selection", () => {
  const heading = { from: 2, to: 6 };
  const body = { from: 8, to: 12 };
  const matches = [heading, body];
  const state = EditorState.create({
    doc: "# word\n\nword",
    extensions: [searchReveal, workspaceHighlights, workspaceFindSelection],
  });
  const select = (start: EditorState, hit: (typeof matches)[number]): EditorState =>
    start.update({
      effects: [
        setWorkspaceSearchHighlights.of(matches),
        revealSearchMatch.of({ ...hit, workspace: true }),
      ],
      selection: { anchor: hit.from, head: hit.to },
    }).state;
  const marked = (start: EditorState): [number, number, string][] => {
    const classes: [number, number, string][] = [];
    for (const set of start.facet(EditorView.decorations)) {
      if (typeof set === "function") continue;
      set.between(0, start.doc.length, (from, to, decoration) => {
        const className: unknown = Reflect.get(decoration.spec, "class");
        if (typeof className === "string") classes.push([from, to, className]);
      });
    }
    return classes.sort((left, right) => left[0] - right[0]);
  };
  const hasSelectionStyle = (
    start: EditorState,
    kind: "current" | "demoted" = "current",
  ): boolean =>
    start
      .facet(EditorView.editorAttributes)
      .some(
        (attrs) =>
          typeof attrs !== "function" && attrs["class"] === "cm-workspace-find-selection-" + kind,
      );

  const selected = select(state, heading);
  expect(marked(selected)).toEqual([
    [2, 6, "cm-source-search-current cm-workspace-search-current"],
    [8, 12, "cm-workspace-search-match"],
  ]);
  expect(selected.sliceDoc(selected.selection.main.from, selected.selection.main.to)).toBe("word");
  expect(hasSelectionStyle(selected)).toBe(true);
  expect(hasSelectionStyle(selected.update({ selection: { anchor: 0, head: 2 } }).state)).toBe(
    false,
  );
  expect(
    hasSelectionStyle(
      selected.update({ selection: { anchor: heading.from, head: heading.to } }).state,
    ),
  ).toBe(false);
  // Another workspace highlight message must not re-add the passive mark on the current hit.
  expect(
    marked(selected.update({ effects: setWorkspaceSearchHighlights.of(matches) }).state),
  ).toEqual(marked(selected));
  const demoted = selected.update({ effects: demoteWorkspaceSearchReveal.of(null) }).state;
  expect(marked(demoted)).toEqual([
    [2, 6, "cm-workspace-search-match"],
    [8, 12, "cm-workspace-search-match"],
  ]);
  expect(demoted.selection.eq(selected.selection)).toBe(true);
  expect(hasSelectionStyle(demoted)).toBe(false);
  expect(hasSelectionStyle(demoted, "demoted")).toBe(true);
  expect(
    hasSelectionStyle(demoted.update({ effects: clearWorkspaceSearchReveal.of(null) }).state),
  ).toBe(false);
  const moved = select(selected, body);
  expect(marked(moved)).toEqual([
    [2, 6, "cm-workspace-search-match"],
    [8, 12, "cm-source-search-current cm-workspace-search-current"],
  ]);
  const reset = moved.update({
    effects: [clearWorkspaceSearchReveal.of(null), setWorkspaceSearchHighlights.of([])],
  }).state;
  expect(marked(reset)).toEqual([]);
  expect(hasSelectionStyle(reset)).toBe(false);
});

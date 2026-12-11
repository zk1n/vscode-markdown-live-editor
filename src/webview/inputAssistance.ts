import { Prec, type Extension } from "@codemirror/state";
import { type EditorView, keymap } from "@codemirror/view";
import { sourceNodes } from "../core/markdown/markdownSource.js";
import { addManagedSeparator, structuralProvenance } from "./structuralSpacing.js";

/** An explicit Enter command. No open/save/formatter/update observer edits text. */
export function insertHeadingParagraph(view: EditorView): boolean {
  if (view.composing || view.compositionStarted || view.state.readOnly) return false;
  const selection = view.state.selection;
  if (selection.ranges.length !== 1 || !selection.main.empty) return false;
  const caret = selection.main.head;
  const line = view.state.doc.lineAt(caret);
  if (caret !== line.to) return false;
  const heading = sourceNodes(view.state.doc.toString(), [
    "ATXHeading1",
    "ATXHeading2",
    "ATXHeading3",
    "ATXHeading4",
    "ATXHeading5",
    "ATXHeading6",
  ]).find(
    (node) =>
      view.state.doc.lineAt(node.from).number === line.number &&
      node.to === line.to &&
      node.parent === "Document",
  );
  if (heading === undefined) return false;
  const next =
    line.number < view.state.doc.lines ? view.state.doc.line(line.number + 1) : undefined;
  const separator = view.state
    .field(structuralProvenance, false)
    ?.owned.find((item) => item.heading === line.from && item.blank === next?.from);
  if (separator !== undefined && next?.text === "") {
    const after = view.state.doc.line(next.number + 1);
    if (after.text === "") {
      view.dispatch({ selection: { anchor: after.from }, scrollIntoView: true });
    } else {
      view.dispatch({
        changes: { from: after.from, insert: "\n" },
        selection: { anchor: after.from },
        userEvent: "input.type",
        scrollIntoView: true,
      });
    }
  } else {
    // Reuse an existing writable empty line, but never take it as our separator.
    const insert = next?.text === "" ? "\n" : "\n\n";
    const from = next?.text === "" ? next.from : caret;
    view.dispatch({
      changes: { from, insert },
      selection: { anchor: caret + 2 },
      effects: addManagedSeparator.of({ heading: line.from, blank: caret + 1 }),
      userEvent: "input.type",
      scrollIntoView: true,
    });
  }
  return true;
}

export function headingInputAssistance(isEditable: () => boolean): Extension {
  return Prec.high(
    keymap.of([
      {
        key: "Enter",
        run: (view) => isEditable() && insertHeadingParagraph(view),
      },
    ]),
  );
}

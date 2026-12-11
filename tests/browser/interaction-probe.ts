import { EditorView } from "@codemirror/view";
import { findTables } from "../../src/core/markdown/tableSource.js";

declare function acquireVsCodeApi(): {
  postMessage(value: unknown): void;
  getState(): unknown;
  setState(value: unknown): void;
};
const api = acquireVsCodeApi();
let identity: object = {};
Object.defineProperty(window, "acquireVsCodeApi", {
  value: () => ({
    getState: () => api.getState(),
    setState: (value: unknown) => {
      api.setState(value);
    },
    postMessage: (value: unknown) => {
      if (value && typeof value === "object" && "kind" in value && value.kind === "editor-ready")
        identity = value;
      api.postMessage(value);
    },
  }),
});
function report(event: string, result: unknown): void {
  const json = JSON.stringify(result);
  const details = Object.fromEntries(
    Array.from({ length: Math.ceil(json.length / 150) }, (_, index) => [
      String(index).padStart(2, "0"),
      json.slice(index * 150, (index + 1) * 150),
    ]),
  );
  api.postMessage({ ...identity, kind: "diagnostic", event, details });
}
let acknowledgements = 0;
const received: string[] = [];
window.addEventListener("message", (event: MessageEvent<unknown>) => {
  const message = event.data;
  if (message && typeof message === "object" && "kind" in message)
    received.push(String(message.kind));
  if (
    message &&
    typeof message === "object" &&
    "kind" in message &&
    message.kind === "operation-ack"
  )
    acknowledgements++;
});
function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
function stage(name: string): void {
  report("interaction-stage", { name, acknowledgements });
}
async function wait(check: () => boolean, message: string): Promise<void> {
  const end = Date.now() + 15000;
  while (!check()) {
    if (Date.now() > end)
      throw new Error(
        message +
          ": " +
          String(document.querySelector(".cm-floating-search [role=status]")?.textContent),
      );
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
}
function press(element: HTMLElement, key: string, ctrlKey = false, shiftKey = false): void {
  element.dispatchEvent(
    new KeyboardEvent("keydown", {
      key,
      code: key.length === 1 ? `Key${key.toUpperCase()}` : key,
      ctrlKey,
      shiftKey,
      bubbles: true,
      cancelable: true,
    }),
  );
}
function paste(view: EditorView, text: string): void {
  const data = new DataTransfer();
  data.setData("text/plain", text);
  view.contentDOM.dispatchEvent(
    new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
  );
}
function pointer(
  type: string,
  button: HTMLButtonElement,
  options: {
    readonly button: number;
    readonly buttons: number;
    readonly x: number;
    readonly y: number;
  },
): void {
  button.dispatchEvent(
    new PointerEvent(type, {
      pointerId: 41,
      pointerType: "mouse",
      isPrimary: true,
      bubbles: true,
      cancelable: true,
      button: options.button,
      buttons: options.buttons,
      clientX: options.x,
      clientY: options.y,
    }),
  );
}
function textPosition(
  view: EditorView,
  value: string,
  expectedFrom: number,
): { readonly node: Text; readonly offset: number } | undefined {
  const walker = document.createTreeWalker(view.contentDOM, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    let offset = node.textContent?.indexOf(value) ?? -1;
    while (offset >= 0) {
      if (view.posAtDOM(node, offset) === expectedFrom) return { node: node as Text, offset };
      offset = node.textContent?.indexOf(value, offset + 1) ?? -1;
    }
  }
  return undefined;
}
function visibleParagraphAfterTable(
  view: EditorView,
  table: { readonly to: number },
): { readonly from: number; readonly text: string; readonly node: Text; readonly offset: number } {
  const document = view.state.doc;
  for (let number = document.lineAt(table.to).number + 1; number <= document.lines; number++) {
    const line = document.line(number);
    if (!line.text.trim()) continue;
    const position = textPosition(view, line.text, line.from);
    if (position) return { from: line.from, text: line.text, ...position };
  }
  throw new Error("no visible source paragraph after first table");
}
async function run(): Promise<void> {
  await import("../../src/webview/editor.js");
  const content = document.querySelector<HTMLElement>(".cm-content");
  const view = content && EditorView.findFromDOM(content);
  check(view, "editor missing");
  await wait(() => view.contentDOM.contentEditable === "true", "controller not ready");
  const source = view.state.doc.toString();
  if (source.startsWith("\u65e5\u672c\u8a9e ")) {
    view.focus();
    view.dispatch({ selection: { anchor: 3 } });
    paste(view, "!");
    check(
      view.state.doc.toString() === source.slice(0, 3) + "!" + source.slice(3),
      "CP932 edit failed",
    );
    const ack = acknowledgements;
    press(view.contentDOM, "s", true);
    await wait(() => acknowledgements > ack, "CP932 Live Save did not finish");
    report("interaction-result", { ok: true, text: view.state.doc.toString(), synthetic: true });
    return;
  }
  const gutter = Array.from(view.dom.querySelectorAll(".cm-lineNumbers .cm-gutterElement")).find(
    (element) => element.textContent === "3" && element.getBoundingClientRect().height > 0,
  );
  const minimap = view.dom.querySelector(".cm-minimap");
  check(gutter instanceof HTMLElement && minimap instanceof HTMLElement, "editor chrome missing");
  check(getComputedStyle(gutter).cursor === "default", "line numbers use a link cursor");
  const scroller = view.scrollDOM;
  const rightGap = window.innerWidth - scroller.getBoundingClientRect().right;
  check(Math.abs(rightGap) < 1, `vertical scrollbar is inset by ${String(rightGap)}px`);
  const priorOverflow = scroller.style.overflow;
  const scrollbarStyle = document.createElement("style");
  scrollbarStyle.textContent = ".cm-scroller::-webkit-scrollbar { width: 12px; height: 12px; }";
  document.head.append(scrollbarStyle);
  scroller.style.overflow = "scroll"; // Test both scrollbars even for a short document.
  try {
    await wait(() => {
      const bounds = scroller.getBoundingClientRect();
      const map = minimap.getBoundingClientRect();
      return (
        scroller.offsetWidth > scroller.clientWidth &&
        scroller.offsetHeight > scroller.clientHeight &&
        Math.abs(bounds.right - view.dom.getBoundingClientRect().right) < 1 &&
        Math.abs(bounds.left + scroller.clientLeft + scroller.clientWidth - map.right) < 1 &&
        Math.abs(bounds.top + scroller.clientTop - map.top) < 1 &&
        Math.abs(bounds.top + scroller.clientTop + scroller.clientHeight - map.bottom) < 1 &&
        map.width >= 36 &&
        minimap.contains(document.elementFromPoint(map.left + 3, map.top + 3)) &&
        view.contentDOM.getBoundingClientRect().right <= map.left + 1
      );
    }, "expected text, minimap, then native scrollbar at the outer edge");
  } finally {
    scroller.style.overflow = priorOverflow;
    scrollbarStyle.remove();
  }
  const clickedLine = view.state.doc.line(3);
  // Restoring overflow and applying the initial VS Code style can redraw gutters.
  // Use a connected row with current geometry, not the pre-scrollbar DOM node.
  let click: { readonly row: HTMLElement; readonly pointer: PointerEventInit } | undefined;
  view.requestMeasure();
  await wait(() => {
    const row = Array.from(
      view.dom.querySelectorAll<HTMLElement>(".cm-lineNumbers .cm-gutterElement"),
    ).find((element) => element.isConnected && element.textContent === "3");
    if (!row) return false;
    const bounds = row.getBoundingClientRect();
    if (bounds.width <= 0 || bounds.height <= 0) return false;
    const clientX = bounds.left + bounds.width / 2;
    const clientY = bounds.top + bounds.height / 2;
    if (view.lineBlockAtHeight(clientY - view.documentTop).from !== clickedLine.from) return false;
    click = { row, pointer: { bubbles: true, button: 0, pointerId: 1, clientX, clientY } };
    return true;
  }, "line 3 gutter geometry did not settle");
  check(click?.row.isConnected, "settled line-number row is no longer connected");
  click.row.dispatchEvent(new PointerEvent("pointerdown", click.pointer));
  click.row.dispatchEvent(new PointerEvent("pointerup", click.pointer));
  check(
    view.state.selection.main.from === clickedLine.from &&
      view.state.selection.main.to === clickedLine.to,
    "line-number click stopped selecting the whole line",
  );
  view.dispatch({ selection: { anchor: 0 } });
  stage("line-number-cursor-and-native-scrollbar-order");
  view.focus();
  const priorMaxHeight = scroller.style.maxHeight;
  const priorScrollTop = scroller.scrollTop;
  scroller.style.maxHeight = "48px";
  try {
    scroller.scrollTop = 0;
    check(
      scroller.scrollHeight > scroller.clientHeight + 12,
      "minimap wheel test has no scroll range",
    );
    const selection = view.state.selection;
    const wheel = (init: WheelEventInit): WheelEvent => {
      const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, ...init });
      (minimap.querySelector("canvas") ?? minimap).dispatchEvent(event);
      return event;
    };
    const down = wheel({ deltaY: 12 });
    check(down.defaultPrevented, "minimap wheel was not routed to the editor");
    await wait(() => scroller.scrollTop === 12, "minimap wheel down did not scroll the editor");
    const zoom = wheel({ deltaY: 12, ctrlKey: true });
    check(!zoom.defaultPrevented && scroller.scrollTop === 12, "minimap swallowed Ctrl+wheel");
    wheel({ deltaY: -12 });
    await wait(() => scroller.scrollTop === 0, "minimap wheel up did not scroll the editor");
    wheel({ deltaMode: WheelEvent.DOM_DELTA_LINE, deltaY: 1 });
    await wait(
      () => scroller.scrollTop === Math.round(view.defaultLineHeight),
      "line-mode wheel did not scroll by an editor line",
    );
    check(
      view.state.selection.eq(selection) && document.activeElement === view.contentDOM,
      "minimap wheel moved the caret or focus",
    );
  } finally {
    scroller.style.maxHeight = priorMaxHeight;
    scroller.scrollTop = priorScrollTop;
  }
  stage("minimap-wheel-scroll");
  const rows = view.contentDOM.querySelectorAll(".cm-table-row");
  const cell = rows[2]?.querySelector<HTMLElement>("[data-table-cell]");
  check(cell, "empty cell missing");
  const rect = cell.getBoundingClientRect();
  cell.dispatchEvent(
    new MouseEvent("mousedown", {
      button: 0,
      clientX: rect.left + 10,
      clientY: rect.top + 10,
      bubbles: true,
      cancelable: true,
    }),
  );
  cell.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  await Promise.resolve();
  paste(view, "CELL");
  check(
    view.hasFocus && view.state.doc.toString().includes("|CELL|"),
    "empty click/paste route failed",
  );
  press(view.contentDOM, "Tab");
  paste(view, "SECOND");
  press(view.contentDOM, "Tab");
  paste(view, "NEWROW");
  check(view.state.doc.toString().includes("| NEWROW |  |"), "last Tab/new-row input failed");
  for (const action of ["column-append", "row-append"] as const) {
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          resolve();
        }),
      ),
    );
    const button = view.dom.querySelector<HTMLButtonElement>(`[data-table-add="${action}"]`);
    check(button, "plus missing");
    const bounds = button.getBoundingClientRect();
    const point = { x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 };
    const before = view.state.doc.toString();
    const beforeTable = findTables(before)[0];
    check(beforeTable, "table source missing before append");
    const beforeColumns = beforeTable.rows[0]?.cells.length;
    check(beforeColumns !== undefined, "table has no columns before append");

    // Synthetic DOM evidence only: the control must reject a context click and a dragged release.
    pointer("pointerdown", button, { button: 2, buttons: 2, ...point });
    pointer("pointerup", button, { button: 2, buttons: 0, ...point });
    check(view.state.doc.toString() === before, "right-click changed source");
    pointer("pointerdown", button, { button: 0, buttons: 1, ...point });
    pointer("pointermove", button, { button: 0, buttons: 1, x: point.x + 8, y: point.y + 8 });
    pointer("pointerup", button, { button: 0, buttons: 0, ...point });
    button.dispatchEvent(
      new MouseEvent("click", { button: 0, detail: 1, bubbles: true, cancelable: true, ...point }),
    );
    check(view.state.doc.toString() === before, "dragged table control changed source");

    pointer("pointerdown", button, { button: 0, buttons: 1, ...point });
    check(view.state.doc.toString() === before, "pointerdown changed source");
    pointer("pointerup", button, { button: 0, buttons: 0, ...point });
    button.dispatchEvent(
      new MouseEvent("click", { button: 0, detail: 1, bubbles: true, cancelable: true, ...point }),
    );
    await wait(() => {
      const after = findTables(view.state.doc.toString())[0];
      return action === "column-append"
        ? after?.rows.every((row) => row.cells.length === beforeColumns + 1) === true
        : after?.rows.length === beforeTable.rows.length + 1;
    }, `${action} did not append expected source shape`);
    check(view.hasFocus, "plus lost focus");
  }
  const tableSource = view.state.doc.toString();
  const firstTable = findTables(tableSource)[0];
  check(firstTable, "first table missing after table actions");
  const visibleAfter = visibleParagraphAfterTable(view, firstTable);
  const range = document.createRange();
  range.setStart(visibleAfter.node, visibleAfter.offset);
  range.setEnd(visibleAfter.node, visibleAfter.offset + visibleAfter.text.length);
  const rangeBounds = range.getBoundingClientRect();
  const sourcePosition = view.posAtDOM(visibleAfter.node, visibleAfter.offset);
  const lineBlock = view.lineBlockAt(visibleAfter.from);
  const sourceCaret = view.coordsAtPos(visibleAfter.from);
  check(
    sourcePosition === visibleAfter.from,
    "visible paragraph maps to the wrong source position",
  );
  check(
    lineBlock.from <= visibleAfter.from && lineBlock.to >= visibleAfter.from,
    "line block misses paragraph",
  );
  check(
    rangeBounds.height > 0 && sourceCaret && sourceCaret.bottom > sourceCaret.top,
    "post-table paragraph has no measurable range/caret",
  );
  stage("table complete");

  press(view.contentDOM, "f", true);
  const searchQuery = view.dom.querySelector<HTMLInputElement>("[data-search-input=query]");
  check(searchQuery, "Ctrl+F did not open floating UI");
  const latestCell = view.contentDOM.querySelector<HTMLElement>("[data-table-cell]");
  check(latestCell, "table cell missing for search Escape");
  const latestBounds = latestCell.getBoundingClientRect();
  latestCell.dispatchEvent(
    new MouseEvent("mousedown", {
      button: 0,
      clientX: latestBounds.left + 4,
      clientY: latestBounds.top + 4,
      bubbles: true,
      cancelable: true,
    }),
  );
  latestCell.dispatchEvent(new MouseEvent("click", { button: 0, bubbles: true, cancelable: true }));
  await new Promise<void>((resolve) =>
    requestAnimationFrame(() => {
      resolve();
    }),
  );
  const latestSelection = view.state.selection.main;
  // The selection update can replace cell spans. Keys arrive at the live
  // contenteditable, never at a detached span captured before the click.
  press(view.contentDOM, "Escape");
  check(view.dom.querySelector(".cm-floating-search") === null, "content Escape left search open");
  check(
    view.state.selection.main.eq(latestSelection) && view.state.doc.toString() === tableSource,
    "content Escape did not preserve the latest table selection/source",
  );

  press(view.contentDOM, "h", true);
  const query = view.dom.querySelector<HTMLInputElement>("[data-search-input=query]");
  const replacement = view.dom.querySelector<HTMLInputElement>("[data-search-input=replacement]");
  check(query && replacement, "Ctrl+H did not open floating UI");
  const queryBounds = query.parentElement?.getBoundingClientRect();
  const replacementBounds = replacement.parentElement?.getBoundingClientRect();
  check(queryBounds && replacementBounds, "search input frames missing");
  check(
    Math.abs(queryBounds.left - replacementBounds.left) < 0.5 &&
      Math.abs(queryBounds.right - replacementBounds.right) < 0.5 &&
      Math.abs(queryBounds.width - replacementBounds.width) < 0.5,
    `search input frames differ: ${JSON.stringify({ queryBounds, replacementBounds })}`,
  );
  query.value = "needle";
  query.dispatchEvent(new InputEvent("input", { bubbles: true }));
  const searchReady = (): boolean => {
    const status = view.dom.querySelector<HTMLElement>('[role="status"]');
    return (
      /^[1-3] \/ 3$/.test(status?.textContent ?? "") &&
      status?.getAttribute("aria-busy") !== "true" &&
      status?.dataset["searchPending"] !== "true"
    );
  };
  await wait(searchReady, "worker did not find full-source matches");
  replacement.focus();
  replacement.value = "FOUND";
  replacement.dispatchEvent(new InputEvent("input", { bubbles: true }));
  await wait(searchReady, "replacement query not ready");
  const all = view.dom.querySelector<HTMLButtonElement>(
    'button[aria-label="すべて置換"],button[aria-label="Replace all"]',
  );
  check(all, "replace all missing");
  all.focus();
  all.click();
  await wait(
    () => view.state.doc.toString() === tableSource.replaceAll("needle", "FOUND"),
    "replace all did not apply",
  );
  press(all, "Escape");
  check(view.hasFocus, "search Escape lost focus");
  let ack = acknowledgements;
  press(view.contentDOM, "s", true);
  await wait(
    () => acknowledgements > ack && view.contentDOM.contentEditable === "true",
    "Save did not finish",
  );
  stage("saved before undo");
  const replaced = view.state.doc.toString();
  ack = acknowledgements;
  press(view.contentDOM, "z", true);
  await wait(
    () => view.state.doc.toString() === tableSource && acknowledgements > ack,
    "replace all was not one Undo",
  );
  stage("undo complete");
  ack = acknowledgements;
  press(view.contentDOM, "y", true);
  await wait(
    () => view.state.doc.toString() === replaced && acknowledgements > ack,
    "replace all Redo failed",
  );
  stage("redo complete");
  paste(view, "AFTERSEARCH");
  check(
    view.state.doc.toString().includes("AFTERSEARCH"),
    "Escape/Undo/Redo immediate input missing",
  );
  // Synthetic keyboard events cannot perform the browser default Ctrl+End.
  // Establish the image-test insertion site, then use the real Paste handler.
  view.dispatch({ selection: { anchor: view.state.doc.length } });
  paste(view, "\n");
  const image = new DataTransfer();
  const bytes = Uint8Array.from(
    atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
    ),
    (char) => char.charCodeAt(0),
  );
  image.items.add(new File([bytes], "interaction.png", { type: "image/png" }));
  view.contentDOM.dispatchEvent(
    new ClipboardEvent("paste", { clipboardData: image, bubbles: true, cancelable: true }),
  );
  await wait(() => view.state.doc.toString().includes("attachments/"), "Host image import failed");
  check(view.hasFocus, "image import lost focus");
  paste(view, "AFTERIMAGE");
  check(
    view.state.doc.toString().includes(")\nAFTERIMAGE"),
    "image immediate input not on text line: " + view.state.doc.toString().slice(-220),
  );
  ack = acknowledgements;
  press(view.contentDOM, "s", true);
  await wait(() => acknowledgements > ack, "final Save did not finish");
  await new Promise<void>((resolve) =>
    requestAnimationFrame(() => {
      resolve();
    }),
  );
  const caret = view.coordsAtPos(view.state.selection.main.head);
  check(caret && caret.bottom > caret.top, "caret has no visible height");
  report("interaction-result", {
    ok: true,
    text: view.state.doc.toString(),
    focused: view.hasFocus,
    caret,
    synthetic: true,
    tableSourceGeometry: {
      text: visibleAfter.text,
      from: visibleAfter.from,
      sourcePosition,
      lineBlock: {
        from: lineBlock.from,
        to: lineBlock.to,
        top: lineBlock.top,
        bottom: lineBlock.bottom,
      },
      rangeBounds,
      sourceCaret,
    },
    rows: view.dom.querySelectorAll(".cm-table-row").length,
  });
}
void run().catch((error: unknown) => {
  report("interaction-result", {
    ok: false,
    error: String(error),
    received,
    editable: document.querySelector(".cm-content")?.getAttribute("contenteditable"),
    status: document.getElementById("editor-status")?.textContent,
  });
});

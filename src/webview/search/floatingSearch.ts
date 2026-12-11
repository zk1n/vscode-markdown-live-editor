import {
  EditorSelection,
  Prec,
  StateEffect,
  StateField,
  type Extension,
  type Text,
  type SelectionRange,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  hasHoverTooltips,
  closeHoverTooltips,
  keymap,
  type ViewUpdate,
} from "@codemirror/view";
import { createControlledTooltip, type ControlledTooltip } from "../controlledTooltip.js";
import { executeSearch, type SearchExecutor } from "./searchExecutor.js";
import type { SearchMatch, SearchOptions, SearchResult } from "./searchPlan.js";
import {
  clearWorkspaceSearchReveal,
  demoteWorkspaceSearchReveal,
  revealSearchMatch,
  searchReveal,
  searchPresentation,
  setSearchPresentation,
} from "../livePreview/searchReveal.js";

const setMatches = StateEffect.define<readonly SearchMatch[]>();
export const setWorkspaceSearchHighlights =
  StateEffect.define<readonly { from: number; to: number }[]>();
const workspaceHit = Decoration.mark({ class: "cm-workspace-search-match" });
const workspaceCurrent = Decoration.mark({
  class: "cm-source-search-current cm-workspace-search-current",
});
export const workspaceHighlights = StateField.define({
  create: () => Decoration.none,
  update(value, transaction) {
    let next = transaction.docChanged ? Decoration.none : value;
    for (const effect of transaction.effects) {
      if (effect.is(setWorkspaceSearchHighlights)) {
        next = Decoration.set(
          effect.value
            .filter(({ from, to }) => from < to)
            .map(({ from, to }) => workspaceHit.range(from, to)),
          true,
        );
      }
    }
    return next;
  },
  provide: (field) =>
    // The theme mark belongs inside the heading's styled text, not around it.
    Prec.high(
      EditorView.decorations.compute([field, searchReveal], (state) => {
        const hits = state.field(field);
        const current = state.field(searchReveal, false);
        if (current?.workspace !== true || current.from >= current.to) return hits;
        // Use one mark, never one for the match and a second for its selection.
        return hits.update({
          filter: (from, to) => from !== current.from || to !== current.to,
          add: [workspaceCurrent.range(current.from, current.to)],
        });
      }),
    ),
});
export const workspaceFindSelection = StateField.define<"current" | "demoted" | undefined>({
  create: () => undefined,
  update(value, transaction) {
    // Preserve real selection for editing/copy, but relinquish presentation on
    // any new selection (even reselecting the same text) or on editing.
    let next = transaction.docChanged || transaction.selection !== undefined ? undefined : value;
    for (const effect of transaction.effects) {
      if (effect.is(clearWorkspaceSearchReveal)) next = undefined;
      if (effect.is(demoteWorkspaceSearchReveal) && next === "current") next = "demoted";
      if (effect.is(revealSearchMatch)) {
        const hit = effect.value;
        const { main, ranges } = transaction.newSelection;
        next =
          hit?.workspace === true &&
          ranges.length === 1 &&
          !main.empty &&
          main.from === hit.from &&
          main.to === hit.to
            ? "current"
            : undefined;
      }
    }
    return next;
  },
  provide: (field) =>
    EditorView.editorAttributes.from(field, (ownsSelection): Record<string, string> =>
      ownsSelection ? { class: "cm-workspace-find-selection-" + ownsSelection } : {},
    ),
});
const BUSY_STATUS_DELAY_MS = 200;
export const searchMatches = StateField.define<readonly SearchMatch[]>({
  create: () => [],
  update(value, transaction) {
    let next = transaction.docChanged ? [] : value;
    for (const effect of transaction.effects) if (effect.is(setMatches)) next = effect.value;
    return next;
  },
});
const currentHighlight = StateField.define({
  create: () => Decoration.none,
  update(value, transaction) {
    let next = transaction.docChanged ? Decoration.none : value;
    for (const effect of transaction.effects) {
      if (effect.is(revealSearchMatch)) {
        const match = effect.value;
        next =
          match && match.workspace !== true && match.from < match.to
            ? Decoration.set([
                Decoration.mark({ class: "cm-source-search-current" }).range(match.from, match.to),
              ])
            : Decoration.none;
      }
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});
const highlights = StateField.define({
  create: () => Decoration.none,
  update(value, transaction) {
    let next = transaction.docChanged ? Decoration.none : value;
    for (const effect of transaction.effects)
      if (effect.is(setMatches))
        next = Decoration.set(
          effect.value
            .filter((match) => match.from < match.to)
            .map((match) =>
              Decoration.mark({ class: "cm-source-search-match" }).range(match.from, match.to),
            ),
          true,
        );
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

const labels = {
  ja: {
    find: "検索",
    replace: "置換",
    next: "次の一致",
    previous: "前の一致",
    close: "閉じる (Esc)",
    one: "置換",
    all: "すべて置換",
    case: "大文字小文字を区別",
    word: "単語単位",
    regex: "正規表現",
    selection: "選択範囲内",
    empty: "一致なし",
    busy: "検索中…",
    invalid: "正規表現が正しくありません",
    limit: "検索範囲または一致数が上限を超えています",
    timeout: "検索を中断しました。条件を簡単にしてください",
    unavailable: "検索を開始できませんでした",
  },
  en: {
    find: "Find",
    replace: "Replace",
    next: "Next match",
    previous: "Previous match",
    close: "Close (Esc)",
    one: "Replace",
    all: "Replace all",
    case: "Match case",
    word: "Whole word",
    regex: "Regular expression",
    selection: "In selection",
    empty: "No matches",
    busy: "Searching…",
    invalid: "Invalid regular expression",
    limit: "Search size or match limit exceeded",
    timeout: "Search stopped. Simplify the expression",
    unavailable: "Search could not start",
  },
};

export function createFloatingSearch(options: {
  isReady: () => boolean;
  isEditable: () => boolean;
  save: () => void;
  executor?: SearchExecutor;
}): {
  extension: Extension;
  open(view: EditorView, replace: boolean): void;
} {
  const instances = new WeakMap<EditorView, FloatingSearch>();
  let openView: EditorView | undefined;
  class FloatingSearch {
    readonly dom = document.createElement("section");
    private readonly query = document.createElement("input");
    private readonly replacement = document.createElement("input");
    private readonly replaceRow = document.createElement("div");
    private readonly status = document.createElement("span");
    private readonly toggles = new Map<keyof SearchOptions | "scope", HTMLButtonElement>();
    private readonly replaceButtons: HTMLButtonElement[] = [];
    private readonly expand: HTMLButtonElement;
    private readonly tooltip: ControlledTooltip;
    private readonly text = document.documentElement.lang.startsWith("ja") ? labels.ja : labels.en;
    private abort: AbortController | undefined;
    private snapshot: Text | undefined;
    private result: SearchResult = { matches: [] };
    private saved: SelectionRange;
    private scope: { from: number; to: number } | undefined;
    private current = -1;
    private opened = false;
    private selectionMovedOutsideForm = false;
    private destroyed = false;
    private generation = 0;
    private pending = false;
    private confirmedStatus = "—";
    private confirmedStatusLabel = "検索結果未確定";
    private busyStatusTimer: ReturnType<typeof setTimeout> | undefined;
    constructor(readonly view: EditorView) {
      instances.set(view, this);
      this.saved = view.state.selection.main;
      this.dom.className = "cm-floating-search";
      this.tooltip = createControlledTooltip(this.view.dom);
      this.dom.setAttribute("role", "search");
      this.dom.setAttribute("aria-label", this.text.find);
      this.query.type = this.replacement.type = "text";
      this.query.placeholder = this.text.find;
      this.replacement.placeholder = this.text.replace;
      this.query.setAttribute("aria-label", this.text.find);
      this.replacement.setAttribute("aria-label", this.text.replace);
      this.query.dataset["searchInput"] = "query";
      this.replacement.dataset["searchInput"] = "replacement";
      const row = document.createElement("div");
      row.className = "cm-floating-search-row cm-search-input-row";
      this.expand = this.button("", `${this.text.replace} / ${this.text.find}`, () => {
        this.setExpanded(this.replaceRow.hidden !== false);
      });
      this.expand.className = "cm-search-expand";
      const navigation = document.createElement("div");
      navigation.className = "cm-search-actions";
      navigation.append(
        this.button("↑", this.text.previous, () => this.navigate(-1)),
        this.button("↓", this.text.next, () => this.navigate(1)),
        this.button("×", this.text.close, () => {
          this.close(true);
        }),
      );
      this.replaceRow.className = "cm-floating-search-row cm-search-input-row";
      const one = this.button(this.text.one, this.text.one, () => {
        this.replace(false);
      });
      const all = this.button(this.text.all, this.text.all, () => {
        this.replace(true);
      });
      this.replaceButtons.push(one, all);
      const replaceActions = document.createElement("div");
      replaceActions.className = "cm-search-actions";
      replaceActions.append(one, all);
      for (const [key, display, label] of [
        ["caseSensitive", "Aa", this.text.case],
        ["wholeWord", "ab", this.text.word],
        ["regexp", ".*", this.text.regex],
        ["scope", this.text.selection, this.text.selection],
      ] as const) {
        const button = this.button(display, label, () => {
          button.setAttribute(
            "aria-pressed",
            String(button.getAttribute("aria-pressed") !== "true"),
          );
          this.refresh();
        });
        button.setAttribute("aria-pressed", "false");
        this.toggles.set(key, button);
      }
      this.status.setAttribute("role", "status");
      this.status.setAttribute("aria-live", "polite");
      this.status.textContent = this.confirmedStatus;
      this.status.setAttribute("aria-label", this.confirmedStatusLabel);
      const queryBox = document.createElement("div");
      queryBox.className = "cm-search-query-box";
      this.query.replaceWith(queryBox);
      queryBox.append(this.query);
      for (const option of ["caseSensitive", "wholeWord", "regexp"] as const) {
        const button = this.toggles.get(option);
        if (button) queryBox.append(button);
      }
      const scopeButton = this.toggles.get("scope");
      if (scopeButton) {
        scopeButton.textContent = "";
        scopeButton.className = "cm-search-scope";
        navigation.prepend(scopeButton);
      }
      const replacementBox = document.createElement("div");
      replacementBox.className = "cm-search-query-box cm-search-replacement-box";
      this.replacement.replaceWith(replacementBox);
      replacementBox.append(this.replacement);
      navigation.prepend(this.status);
      row.append(this.expand, queryBox, navigation);
      const spacer = document.createElement("span");
      spacer.className = "cm-search-row-spacer";
      this.replaceRow.append(spacer, replacementBox, replaceActions);
      this.dom.append(row, this.replaceRow);
      this.dom.addEventListener("focusin", () => {
        if (!this.view.state.field(searchPresentation))
          this.view.dispatch({ effects: setSearchPresentation.of(true) });
      });
      this.query.addEventListener("input", () => {
        this.refresh();
      });
      this.replacement.addEventListener("input", () => {
        this.refresh(false);
      });
      this.dom.addEventListener("keydown", (event) => {
        // Keep native input Undo and Tab inside this form; never forward to the table/workbench.
        event.stopPropagation();
        if (event.isComposing || Reflect.get(event, "keyCode") === 229) return;
        if (event.key === "Escape") {
          event.preventDefault();
          if (hasHoverTooltips(this.view.state))
            this.view.dispatch({ effects: closeHoverTooltips });
          else this.close(true);
        } else if (event.key === "Enter" || event.key === "F3") {
          event.preventDefault();
          this.navigate(event.shiftKey ? -1 : 1);
        } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
          event.preventDefault();
          options.save();
        } else if (
          (event.ctrlKey || event.metaKey) &&
          ["f", "h"].includes(event.key.toLowerCase())
        ) {
          event.preventDefault();
          this.open(event.key.toLowerCase() === "h");
        } else if (event.key === "Tab") {
          const controls = [
            ...this.dom.querySelectorAll<HTMLInputElement | HTMLButtonElement>("input, button"),
          ].filter((element) => !element.disabled && !element.closest("[hidden]"));
          const index = controls.findIndex((element) => element === document.activeElement);
          const target =
            controls[(index + (event.shiftKey ? controls.length - 1 : 1)) % controls.length];
          if (target) {
            event.preventDefault();
            target.focus();
          }
        }
      });
      // Scope Escape to this editor, including sibling UI such as the minimap.
      // Capture precedes CM's table keymap; form handling retains its restore policy.
      this.view.dom.addEventListener("keydown", this.escapeOutsideForm, true);
      // After an OS window switch the first Escape can target the webview
      // document/body instead of the editor root.  Listen at the owner
      // document, but only for the currently opened search instance so other
      // editors and workbench UI do not inherit a global Escape hook.
      this.view.dom.ownerDocument.addEventListener("keydown", this.escapeOutsideForm, true);
    }
    private readonly escapeOutsideForm = (event: KeyboardEvent): void => {
      if (
        !this.opened ||
        openView !== this.view ||
        event.key !== "Escape" ||
        (event.target instanceof Node && this.dom.contains(event.target)) ||
        event.isComposing ||
        Reflect.get(event, "keyCode") === 229 ||
        this.view.composing ||
        this.view.compositionStarted
      )
        return;
      if (hasHoverTooltips(this.view.state)) this.view.dispatch({ effects: closeHoverTooltips });
      else this.close(false);
      event.preventDefault();
      event.stopPropagation();
    };
    private setExpanded(expanded: boolean): void {
      this.replaceRow.hidden = !expanded;
      this.expand.setAttribute("aria-expanded", String(expanded));
    }
    private button(display: string, label: string, run: () => void): HTMLButtonElement {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = display;
      button.setAttribute("aria-label", label);
      this.tooltip.attach(button, label);
      button.addEventListener("click", run);
      return button;
    }
    open(replace: boolean): void {
      if (!options.isReady() || this.view.composing || this.view.compositionStarted) return;
      const alreadyOpened = this.opened;
      if (!this.opened) {
        this.saved = this.view.state.selection.main;
        this.scope = this.saved.empty ? undefined : { from: this.saved.from, to: this.saved.to };
        this.toggles.get("scope")?.setAttribute("aria-pressed", "false");
        const selected = this.view.state.sliceDoc(this.saved.from, this.saved.to);
        if (selected && !selected.includes("\n")) this.query.value = selected;
        this.view.dom.append(this.dom);
        this.opened = true;
        openView = this.view;
        this.selectionMovedOutsideForm = false;
      }
      const scope = this.toggles.get("scope");
      if (scope) scope.disabled = this.scope === undefined;
      if (replace || !alreadyOpened) this.setExpanded(replace);
      this.query.focus();
      this.query.select();
      this.refresh();
    }
    close(fromForm: boolean): boolean {
      if (!this.opened) return false;
      const owned = fromForm && this.dom.contains(document.activeElement);
      const match = this.result.matches[this.current];
      const selection =
        owned && !this.selectionMovedOutsideForm && this.snapshot === this.view.state.doc && match
          ? EditorSelection.single(match.to)
          : owned
            ? EditorSelection.single(this.saved.anchor, this.saved.head)
            : undefined;
      this.opened = false;
      if (openView === this.view) openView = undefined;
      this.clearBusyStatusTimer();
      this.generation++;
      this.abort?.abort();
      this.tooltip.hide();
      this.dom.remove();
      this.view.dispatch({
        ...(selection ? { selection } : {}),
        effects: [
          setMatches.of([]),
          revealSearchMatch.of(undefined),
          setSearchPresentation.of(false),
        ],
        scrollIntoView: owned,
      });
      if (owned) this.view.focus();
      return true;
    }
    private enabled(key: keyof SearchOptions | "scope"): boolean {
      return this.toggles.get(key)?.getAttribute("aria-pressed") === "true";
    }
    private refresh(navigate = true): void {
      this.clearBusyStatusTimer();
      this.abort?.abort();
      this.abort = new AbortController();
      const generation = ++this.generation;
      const snapshot = this.view.state.doc;
      const selection = this.view.state.selection.main;
      const previous = this.result.matches[this.current];
      this.pending = true;
      this.snapshot = undefined;
      this.current = -1;
      this.view.dispatch({ effects: [setMatches.of([]), revealSearchMatch.of(undefined)] });
      // Keep the last confirmed count visible while a new generation is
      // pending. The aria-busy/data marker is an independent progress signal;
      // it must not replace the count with an empty or busy string.
      this.status.setAttribute("aria-busy", "true");
      this.status.dataset["searchPending"] = "true";
      this.busyStatusTimer = setTimeout(() => {
        this.busyStatusTimer = undefined;
        if (!this.destroyed && this.opened && generation === this.generation && this.pending)
          this.status.dataset["searchSlow"] = "true";
      }, BUSY_STATUS_DELAY_MS);
      this.setButtons();
      void (options.executor ?? executeSearch)(
        {
          text: snapshot.toString(),
          options: {
            search: this.query.value,
            replace: this.replacement.value,
            caseSensitive: this.enabled("caseSensitive"),
            wholeWord: this.enabled("wholeWord"),
            regexp: this.enabled("regexp"),
          },
          ...(this.enabled("scope") && this.scope ? { scope: this.scope } : {}),
        },
        this.abort.signal,
      )
        .then((result) => {
          if (
            this.destroyed ||
            !this.opened ||
            generation !== this.generation ||
            snapshot !== this.view.state.doc
          )
            return;
          this.clearBusyStatusTimer();
          this.pending = false;
          this.status.removeAttribute("aria-busy");
          delete this.status.dataset["searchPending"];
          delete this.status.dataset["searchSlow"];
          this.snapshot = snapshot;
          this.result = result;
          this.view.dispatch({ effects: setMatches.of(result.matches) });
          if (
            navigate &&
            this.dom.contains(document.activeElement) &&
            this.view.state.selection.main.eq(selection) &&
            result.matches.length
          ) {
            const index = result.matches.findIndex((match) => match.from >= selection.from);
            this.select(index < 0 ? 0 : index);
          } else {
            this.current = result.matches.findIndex(
              (match) => match.from === previous?.from && match.to === previous.to,
            );
            if (this.current >= 0) this.select(this.current);
            else this.showStatus();
          }
        })
        .catch(() => {
          if (generation === this.generation && this.opened) {
            this.clearBusyStatusTimer();
            this.pending = false;
            this.status.removeAttribute("aria-busy");
            delete this.status.dataset["searchPending"];
            delete this.status.dataset["searchSlow"];
            this.result = { matches: [], error: "unavailable" };
            this.showStatus();
          }
        });
    }
    private setButtons(): void {
      for (const button of this.replaceButtons)
        button.setAttribute(
          "aria-disabled",
          String(
            !options.isEditable() ||
              this.pending ||
              !this.result.matches.length ||
              this.snapshot !== this.view.state.doc,
          ),
        );
    }
    private showStatus(): void {
      // A pending generation has no confirmed result. Keep the previous
      // display untouched and let aria-busy/data-search-pending describe it.
      if (this.pending) {
        this.setButtons();
        return;
      }
      let text = this.text.empty;
      let label: string | undefined;
      if (this.result.error) {
        text = this.text[this.result.error];
      } else if (this.result.matches.length) {
        const current = this.current + 1;
        const total = this.result.matches.length;
        const compact = (value: number): string => (value > 9999 ? "9999+" : String(value));
        text = `${compact(current)} / ${compact(total)}`;
        label = `${String(current)} / ${String(total)}`;
      }
      this.confirmedStatus = text;
      this.confirmedStatusLabel = label ?? text;
      if (this.status.textContent !== text) this.status.textContent = text;
      if (label === undefined) this.status.removeAttribute("aria-label");
      else this.status.setAttribute("aria-label", label);
      this.query.setAttribute("aria-invalid", String(this.result.error === "invalid"));
      this.setButtons();
    }
    private select(index: number): void {
      const match = this.result.matches[index];
      if (!match || !options.isReady()) return;
      this.current = index;
      this.view.dispatch({
        effects: [
          revealSearchMatch.of(match),
          EditorView.scrollIntoView(match.from, { y: "nearest" }),
        ],
      });
      this.showStatus();
    }
    navigate(direction: number): boolean {
      if (!this.opened) {
        this.open(false);
        return true;
      }
      if (this.snapshot === this.view.state.doc && this.result.matches.length && options.isReady())
        this.select(
          this.current < 0
            ? direction < 0
              ? this.result.matches.length - 1
              : 0
            : (this.current + direction + this.result.matches.length) % this.result.matches.length,
        );
      return true;
    }
    private replace(all: boolean): void {
      if (
        !options.isEditable() ||
        this.view.composing ||
        this.view.compositionStarted ||
        this.snapshot !== this.view.state.doc
      )
        return;
      const matches = all
        ? this.result.matches
        : this.result.matches.slice(this.current, this.current + 1);
      if (!matches.length) return;
      this.view.dispatch({
        changes: matches,
        userEvent: "input.replace",
        effects: revealSearchMatch.of(undefined),
      });
    }
    update(update: ViewUpdate): void {
      if (!this.opened) return;
      if (update.focusChanged && update.view.hasFocus) {
        requestAnimationFrame(() => {
          if (!this.destroyed && this.opened && this.view.hasFocus) {
            this.saved = this.view.state.selection.main;
            this.selectionMovedOutsideForm = true;
            this.view.dispatch({ effects: setSearchPresentation.of(false) });
          }
        });
      }
      if (update.selectionSet && !update.docChanged && this.view.hasFocus) {
        this.saved = this.view.state.selection.main;
        this.selectionMovedOutsideForm = true;
      }
      if (update.docChanged) {
        this.saved = this.view.hasFocus
          ? this.view.state.selection.main
          : this.saved.map(update.changes);
        if (this.view.hasFocus) this.selectionMovedOutsideForm = true;
        if (this.scope)
          this.scope = {
            from: update.changes.mapPos(this.scope.from, -1),
            to: update.changes.mapPos(this.scope.to, 1),
          };
        this.abort?.abort();
        this.clearBusyStatusTimer();
        this.snapshot = undefined;
        const generation = ++this.generation;
        queueMicrotask(() => {
          if (!this.destroyed && this.opened && generation === this.generation) this.refresh();
        });
      }
      this.setButtons();
    }
    destroy(): void {
      this.destroyed = true;
      this.clearBusyStatusTimer();
      this.view.dom.removeEventListener("keydown", this.escapeOutsideForm, true);
      this.view.dom.ownerDocument.removeEventListener("keydown", this.escapeOutsideForm, true);
      if (openView === this.view) openView = undefined;
      this.abort?.abort();
      this.tooltip.destroy();
      this.dom.remove();
      instances.delete(this.view);
    }
    private clearBusyStatusTimer(): void {
      if (this.busyStatusTimer === undefined) return;
      clearTimeout(this.busyStatusTimer);
      this.busyStatusTimer = undefined;
    }
  }
  return {
    open: (view, replace) => instances.get(view)?.open(replace),
    extension: [
      searchReveal,
      searchPresentation,
      searchMatches,
      highlights,
      currentHighlight,
      workspaceHighlights,
      workspaceFindSelection,
      ViewPlugin.fromClass(FloatingSearch),
      keymap.of([
        {
          key: "F3",
          run: (view) => instances.get(view)?.navigate(1) ?? false,
          preventDefault: true,
          stopPropagation: true,
        },
        {
          key: "Shift-F3",
          run: (view) => instances.get(view)?.navigate(-1) ?? false,
          preventDefault: true,
          stopPropagation: true,
        },
      ]),
      EditorView.baseTheme({
        ".cm-floating-search": {
          position: "absolute",
          top: "4px",
          right: "8px",
          width: "min(460px, calc(100% - 16px))",
          boxSizing: "border-box",
          padding: "6px",
          zIndex: "25",
          font: "12px var(--vscode-font-family, sans-serif)",
          color: "var(--vscode-editorWidget-foreground, inherit)",
          background: "var(--vscode-editorWidget-background, #252526)",
          border: "1px solid var(--vscode-editorWidget-border, #888)",
          boxShadow: "0 2px 8px var(--vscode-widget-shadow, #0005)",
          display: "grid",
          gridTemplateColumns: "auto minmax(72px, 1fr) minmax(0, max-content)",
          columnGap: "3px",
          rowGap: "3px",
        },
        ".cm-search-input-row": { display: "contents" },
        ".cm-search-expand, .cm-search-row-spacer": { gridColumn: "1" },
        ".cm-search-actions": {
          gridColumn: "3",
          display: "flex",
          gap: "4px",
          alignItems: "center",
          justifyContent: "flex-end",
          flexWrap: "wrap",
          minWidth: "0",
        },
        ".cm-floating-search [hidden]": { display: "none" },
        ".cm-search-expand::before": {
          content: "''",
          display: "block",
          width: "6px",
          height: "6px",
          borderRight: "1.5px solid currentColor",
          borderBottom: "1.5px solid currentColor",
          transform: "rotate(-45deg)",
          margin: "0 3px",
        },
        ".cm-search-expand[aria-expanded=true]::before": { transform: "rotate(45deg)" },
        ".cm-search-query-box": {
          gridColumn: "2",
          display: "flex",
          minWidth: "0",
          width: "100%",
          alignItems: "center",
          border: "1px solid var(--vscode-input-border, transparent)",
          background: "var(--vscode-input-background, #80808022)",
        },
        ".cm-search-query-box:focus-within": { borderColor: "var(--vscode-focusBorder, #168bdd)" },
        ".cm-search-query-box input": {
          flex: "1 1 auto",
          width: "0",
          minWidth: "0",
          border: "none",
          outline: "none",
          background: "transparent",
        },
        ".cm-floating-search [role=status]": {
          whiteSpace: "nowrap",
          // Reserve the largest normal count so input geometry cannot move as
          // asynchronous results cross a digit boundary.
          width: "9ch",
          overflow: "hidden",
          textOverflow: "clip",
          fontVariantNumeric: "tabular-nums",
          fontSize: "11px",
        },
        ".cm-search-scope::before": {
          content: "''",
          display: "block",
          width: "12px",
          height: "10px",
          borderLeft: "1px solid currentColor",
          borderRight: "1px solid currentColor",
          background:
            "repeating-linear-gradient(to bottom, transparent 0 2px, currentColor 2px 3px, transparent 3px 4px)",
        },
        ".cm-floating-search input": {
          minWidth: "0",
          width: "100%",
          padding: "3px 4px",
          color: "var(--vscode-input-foreground, inherit)",
          background: "var(--vscode-input-background, #333)",
          border: "1px solid var(--vscode-input-border, transparent)",
        },
        ".cm-floating-search button": {
          cursor: "pointer",
          color: "inherit",
          background: "transparent",
          border: "1px solid transparent",
          borderRadius: "2px",
          padding: "2px 4px",
          margin: "0",
          flexShrink: "0",
          minHeight: "22px",
        },
        ".cm-floating-search button:hover, .cm-floating-search button[aria-pressed=true]": {
          background: "var(--vscode-inputOption-activeBackground, #555)",
          borderColor: "var(--vscode-inputOption-activeBorder, #888)",
        },
        ".cm-floating-search :focus-visible": {
          outline: "1px solid var(--vscode-focusBorder, #168bdd)",
        },
        ".cm-floating-search button:disabled, .cm-floating-search button[aria-disabled=true]": {
          opacity: "0.45",
          cursor: "default",
        },
        ".cm-workspace-search-match": {
          background: "var(--vscode-editor-findMatchHighlightBackground, #ea5c004d)",
          outline: "1px solid var(--vscode-editor-findMatchHighlightBorder, transparent)",
        },
        ".cm-source-search-match": {
          background: "var(--vscode-editor-findMatchHighlightBackground, #ea5c004d)",
          outline: "1px solid var(--vscode-editor-findMatchHighlightBorder, transparent)",
        },
        ".cm-source-search-current": {
          background: "var(--vscode-editor-findMatchBackground, #9e6a03)",
          outline:
            "1px solid var(--vscode-editor-findMatchBorder, var(--vscode-contrastActiveBorder, transparent))",
        },
        ".cm-workspace-search-current": {
          borderRadius: "2px",
          outline:
            "1px solid var(--vscode-editor-findMatchBorder, var(--vscode-contrastActiveBorder, var(--vscode-focusBorder, #007fd4)))",
          outlineOffset: "-1px",
        },
        "&.cm-workspace-find-selection-current > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, &.cm-workspace-find-selection-demoted:not(.cm-focused) > .cm-scroller > .cm-selectionLayer .cm-selectionBackground":
          { visibility: "hidden" },
      }),
    ],
  };
}

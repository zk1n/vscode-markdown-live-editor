import type { WorkspaceSearchHit } from "../core/search/searchPlan.js";

interface FormState {
  readonly search: string;
  readonly include: string;
  readonly exclude: string;
  readonly noIgnore: boolean;
  readonly scopePreference?: "open" | "workspace";
  readonly openOnly?: boolean; // Legacy persisted setting.
  readonly replaceOpen?: boolean;
  readonly pressed: readonly string[];
}

declare function acquireVsCodeApi(): {
  postMessage(value: object): void;
  getState(): FormState | undefined;
  setState(state: FormState): void;
};

const api = acquireVsCodeApi();

function required<T extends HTMLElement>(selector: string, T: new () => T): T {
  const element = document.querySelector(selector);
  if (!(element instanceof T)) throw new Error("Missing workspace search control: " + selector);
  return element;
}
const query = required("#query", HTMLTextAreaElement);
const status = required("#status", HTMLParagraphElement);
const results = required("#results", HTMLDivElement);
const more = required("#more", HTMLButtonElement);
const ignore = required("#ignore", HTMLInputElement);
const include = required("#include", HTMLInputElement);
const exclude = required("#exclude", HTMLInputElement);
const scope = required("#scope-select", HTMLSelectElement);
const form = required("#form", HTMLFormElement);
const replaceToggle = required("#toggle-replace", HTMLButtonElement);
const detailsToggle = required("#toggle-details", HTMLButtonElement);
const details = required("#details", HTMLDivElement);
let hasWorkspace = form.dataset["hasWorkspace"] === "true";
let scopePreference: FormState["scopePreference"];

function setScope(): void {
  const workspace = scope.options[0];
  if (workspace) workspace.disabled = !hasWorkspace;
  scope.value = hasWorkspace && scopePreference !== "open" ? "workspace" : "open";
  updateDetailsIndicator();
}
const replacePane = required("#replace-section", HTMLDetailsElement);
const replacement = required("#replacement", HTMLInputElement);
const preserve = required("#preserve", HTMLInputElement);
const replaceAll = document.querySelector<HTMLButtonElement>("#replace-all");
const toggles = [...document.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")];

interface FileMessage {
  readonly kind: "file";
  readonly id: number;
  readonly index: number;
  readonly label: string;
  readonly hits: readonly WorkspaceSearchHit[];
}

type HostMessage =
  | FileMessage
  | { readonly kind: "scope"; readonly hasWorkspace: boolean; readonly rootsChanged?: true }
  | { readonly kind: "focus"; readonly mode: "search" | "preview" }
  | {
      readonly kind: "done";
      readonly id: number;
      readonly summary: string;
      readonly canReplace?: boolean;
      readonly canReplaceAll?: boolean;
    }
  | { readonly kind: "replace-working"; readonly id: number }
  | { readonly kind: "replace-idle"; readonly id: number }
  | {
      readonly kind: "replace-result";
      readonly id: number;
      readonly message: string;
      readonly refresh: boolean;
    }
  | { readonly kind: "error"; readonly id: number; readonly message: string };

interface FileState {
  readonly file: FileMessage;
  element?: HTMLDetailsElement;
  next: number;
}

const files: FileState[] = [];
const PAGE = 150;
let requestId = 0;
let rendered = 0;
let maxVisible = PAGE;
let timer: ReturnType<typeof setTimeout> | undefined;
let composing = false;
let currentFile = 0;
let canReplace = false;
let canReplaceAll = false;
let replacing = false;
let replacementNote: string | undefined;
let replacementComposing = false;

function updateReplacementControls(): void {
  if (replaceAll)
    replaceAll.disabled = !canReplaceAll || replacing || replacementComposing || files.length === 0;
  for (const button of results.querySelectorAll<HTMLButtonElement>(".apply-replace"))
    button.disabled = !canReplace || replacing || replacementComposing;
}

function requestReplace(scope: "all" | "file" | "hit", file?: number, hit?: number): void {
  if (replacing || replacementComposing || (scope === "all" ? !canReplaceAll : !canReplace)) return;
  api.postMessage({
    kind: "replace",
    id: requestId,
    scope,
    file,
    hit,
    replacement: replacement.value,
    preserveCase: preserve.checked,
  });
}

function replacementButton(scope: "file" | "hit", file: number, hit?: number): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "preview apply-replace";
  button.textContent = status.dataset[scope === "file" ? "replaceFile" : "replaceHit"] ?? "";
  button.addEventListener("click", () => {
    button.focus({ preventScroll: true });
    requestReplace(scope, file, hit);
  });
  return button;
}

function appendMore(): void {
  while (currentFile < files.length && rendered < maxVisible) {
    const state = files[currentFile];
    if (state === undefined) break;
    const { file } = state;
    if (state.element === undefined) {
      state.element = document.createElement("details");
      state.element.open = true;
      const summary = document.createElement("summary");
      summary.className = "file-summary";
      const path = file.label.replaceAll("\\", "/");
      const slash = path.lastIndexOf("/");
      const name = document.createElement("span");
      name.className = "filename";
      name.textContent = path.slice(slash + 1);
      const parent = document.createElement("span");
      parent.className = "file-path";
      parent.textContent = slash < 0 ? "" : path.slice(0, slash);
      const count = document.createElement("span");
      count.className = "count";
      count.textContent = String(file.hits.length);
      summary.append(name, parent, count);
      summary.title = file.label;
      state.element.append(summary);
      const previewButton = document.createElement("button");
      previewButton.type = "button";
      previewButton.className = "preview";
      previewButton.textContent = status.dataset["preview"] ?? "";
      previewButton.addEventListener("click", () => {
        api.postMessage({
          kind: "preview",
          id: file.id,
          file: file.index,
          replacement: replacement.value,
          preserveCase: preserve.checked,
        });
      });
      const actions = document.createElement("div");
      actions.className = "file-actions";
      actions.append(previewButton, replacementButton("file", file.index));
      state.element.append(actions);
      results.append(state.element);
    }
    const fragment = document.createDocumentFragment();
    while (state.next < file.hits.length && rendered < maxVisible) {
      const ordinal = state.next++;
      const hit = file.hits[ordinal];
      if (hit === undefined) break;
      rendered++;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "match";
      button.title = hit.preview;
      const line = document.createElement("span");
      line.className = "line";
      line.textContent = String(hit.startLine + 1);
      const preview = document.createElement("span");
      const begin = Math.max(0, hit.startColumn - hit.previewColumn);
      const end =
        hit.endLine === hit.startLine ? hit.endColumn - hit.previewColumn : hit.preview.length;
      const mark = document.createElement("mark");
      mark.textContent = hit.preview.slice(begin, end);
      preview.append(hit.preview.slice(0, begin), mark, hit.preview.slice(end));
      button.append(line, preview);
      button.addEventListener("click", () => {
        results.querySelector(".match[aria-current]")?.removeAttribute("aria-current");
        button.setAttribute("aria-current", "true");
        api.postMessage({ kind: "open", id: file.id, file: file.index, hit: ordinal });
      });
      const row = document.createElement("div");
      row.className = "match-row";
      const apply = replacementButton("hit", file.index, ordinal);
      apply.title = apply.textContent;
      apply.setAttribute("aria-label", apply.textContent);
      apply.textContent = "↪";
      row.append(button, apply);
      fragment.append(row);
    }
    state.element.append(fragment);
    if (state.next === file.hits.length) currentFile++;
  }
  more.hidden = currentFile >= files.length;
  updateReplacementControls();
}

function run(): void {
  if (!query.value || composing) return;
  status.textContent = replacementNote ?? status.dataset["searching"] ?? "";
  const pressed = (id: string): boolean =>
    toggles.find((button) => button.id === id)?.getAttribute("aria-pressed") === "true";
  api.postMessage({
    kind: "query",
    id: requestId,
    search: query.value,
    include: include.value,
    exclude: exclude.value,
    caseSensitive: pressed("case"),
    wholeWord: pressed("word"),
    regexp: pressed("regex"),
    useIgnore: ignore.checked,
    openOnly: scope.value === "open",
  });
}

function reset(): void {
  clearTimeout(timer);
  api.postMessage({ kind: "cancel" });
  requestId++;
  files.length = 0;
  currentFile = 0;
  rendered = 0;
  maxVisible = PAGE;
  results.replaceChildren();
  more.hidden = true;
  status.textContent = "";
  canReplace = false;
  canReplaceAll = false;
  replacing = false;
  replacementNote = undefined;
  updateReplacementControls();
}

function updateDetailsIndicator(): void {
  detailsToggle.dataset["active"] = String(
    Boolean(
      include.value.trim() ||
      exclude.value.trim() ||
      !ignore.checked ||
      (hasWorkspace && scope.value === "open"),
    ),
  );
}

function schedule(): void {
  updateDetailsIndicator();
  reset();
  if (!composing) saveForm();
  if (query.value && !composing) timer = setTimeout(run, 220);
}

// Keep browser text-field history out of VS Code's active-editor command routing.
// Do not prevent the native caret/IME/history behavior of the input.
for (const field of [query, replacement, include, exclude]) {
  field.addEventListener("keydown", (event) => {
    if (!(event instanceof KeyboardEvent)) return;
    const key = event.key.toLowerCase();
    if (
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      (key === "z" || (key === "y" && !event.shiftKey))
    )
      event.stopPropagation();
  });
}

query.addEventListener("compositionstart", () => {
  composing = true;
  reset();
});
query.addEventListener("compositionend", () => {
  composing = false;
  schedule();
});
query.addEventListener("input", schedule);
query.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing || composing) return;
  event.preventDefault();
  reset();
  run();
});
for (const button of toggles)
  button.addEventListener("click", () => {
    button.setAttribute("aria-pressed", String(button.getAttribute("aria-pressed") !== "true"));
    schedule();
  });
include.addEventListener("input", schedule);
exclude.addEventListener("input", schedule);
ignore.addEventListener("change", schedule);
scope.addEventListener("change", () => {
  if (!hasWorkspace) return;
  scopePreference = scope.value === "open" ? "open" : "workspace";
  schedule();
});
replaceToggle.addEventListener("click", () => {
  setReplaceOpen(!replacePane.open);
  saveForm();
  if (replacePane.open) replacement.focus();
});
detailsToggle.addEventListener("click", () => {
  details.hidden = !details.hidden;
  detailsToggle.setAttribute("aria-expanded", String(!details.hidden));
});
document.querySelector("#form")?.addEventListener("submit", (event) => {
  event.preventDefault();
  reset();
  run();
});
document.querySelector("#clear")?.addEventListener("click", () => {
  query.value = "";
  reset();
  saveForm();
  query.focus();
});
more.addEventListener("click", () => {
  maxVisible += PAGE;
  appendMore();
});
window.addEventListener("message", ({ data }: MessageEvent<HostMessage>) => {
  if (data.kind === "scope") {
    const previous = scope.value;
    hasWorkspace = data.hasWorkspace;
    setScope();
    if (
      query.value &&
      (previous !== scope.value || (data.rootsChanged && scope.value === "workspace"))
    )
      schedule();
  } else if (data.kind === "focus") {
    if (data.mode === "preview") setReplaceOpen(true);
    query.focus();
    query.select();
  } else if (data.id === requestId) {
    if (data.kind === "file") {
      files.push({ file: data, next: 0 });
      appendMore();
    } else if (data.kind === "done") {
      status.textContent = replacementNote ? replacementNote + " · " + data.summary : data.summary;
      canReplace = data.canReplace === true;
      canReplaceAll = data.canReplaceAll === true;
      updateReplacementControls();
    } else if (data.kind === "replace-working" || data.kind === "replace-idle") {
      replacing = data.kind === "replace-working";
      updateReplacementControls();
    } else if (data.kind === "replace-result") {
      if (data.refresh) {
        reset();
        replacementNote = data.message;
        run();
      } else status.textContent = data.message;
    } else status.textContent = data.message;
  }
});
replaceAll?.addEventListener("click", () => {
  replaceAll.focus({ preventScroll: true });
  requestReplace("all");
});
replacement.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.isComposing && !replacementComposing) event.preventDefault();
});
replacement.addEventListener("compositionstart", () => {
  replacementComposing = true;
  updateReplacementControls();
});
replacement.addEventListener("compositionend", () => {
  replacementComposing = false;
  updateReplacementControls();
});
function syncReplaceState(): void {
  document.body.classList.toggle("show-replace", replacePane.open);
  replaceToggle.setAttribute("aria-expanded", String(replacePane.open));
}
function setReplaceOpen(open: boolean): void {
  replacePane.open = open;
  syncReplaceState();
}
replacePane.addEventListener("toggle", syncReplaceState);
for (const control of [replacement, preserve])
  control.addEventListener("input", () => {
    api.postMessage({ kind: "cancel-preview" });
  });
function saveForm(): void {
  api.setState({
    search: query.value,
    include: include.value,
    exclude: exclude.value,
    noIgnore: !ignore.checked,
    replaceOpen: replacePane.open,
    ...(scopePreference === undefined ? {} : { scopePreference }),
    pressed: toggles
      .filter((button) => button.getAttribute("aria-pressed") === "true")
      .map((button) => button.id),
  });
}

query.addEventListener("keydown", (event) => {
  if (
    event.key === "ArrowDown" &&
    !event.isComposing &&
    !composing &&
    query.selectionEnd === query.value.length
  ) {
    const first = results.querySelector<HTMLButtonElement>(".match");
    if (first) {
      event.preventDefault();
      first.focus();
    }
  }
});
results.addEventListener("keydown", (event) => {
  if (
    (event.key !== "ArrowDown" && event.key !== "ArrowUp") ||
    !(event.target instanceof HTMLButtonElement)
  )
    return;
  const enabled = [...results.querySelectorAll<HTMLButtonElement>("details[open] .match")];
  const index = enabled.indexOf(event.target);
  if (index < 0) return;
  event.preventDefault();
  const next = enabled[index + (event.key === "ArrowDown" ? 1 : -1)];
  if (next) next.focus();
  else if (index === 0 && event.key === "ArrowUp") query.focus();
});
const restored = api.getState();
if (restored) {
  query.value = restored.search;
  include.value = restored.include;
  exclude.value = restored.exclude;
  ignore.checked = !restored.noIgnore;
  if (restored.replaceOpen) setReplaceOpen(true);
  if (restored.scopePreference === "open" || restored.scopePreference === "workspace")
    scopePreference = restored.scopePreference;
  else if (restored.openOnly === true) scopePreference = "open";
  for (const button of toggles)
    button.setAttribute("aria-pressed", String(restored.pressed.includes(button.id)));
}
setScope();
api.postMessage({ kind: "ready" });
if (restored?.search) schedule();

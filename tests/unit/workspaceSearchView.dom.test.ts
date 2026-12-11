// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.useRealTimers();
  vi.resetModules();
  vi.unstubAllGlobals();
});

function mountForm(hasWorkspace: boolean): void {
  document.body.innerHTML =
    '<form id="form" data-has-workspace="' +
    String(hasWorkspace) +
    '"><textarea id="query"></textarea>' +
    '<button type="button" id="toggle-replace"></button><button type="button" id="toggle-details"></button><div id="details" hidden>' +
    '<select id="scope-select"><option value="workspace">Workspace</option><option value="open">Open editors</option></select>' +
    '<input id="include"><input id="exclude"><input id="ignore" type="checkbox" checked></div>' +
    '<button type="button" id="clear"></button><button type="submit">Refresh</button>' +
    '<details id="replace-section"><input id="replacement"><input id="preserve"><button type="button" id="replace-all" disabled></button></details></form>' +
    '<p id="status" data-searching="Searching" data-preview="Preview"></p><div id="results"></div>' +
    '<button id="more" hidden></button>';
}

it("keeps keyboard undo and redo native to each search text field", async () => {
  mountForm(true);
  vi.stubGlobal("acquireVsCodeApi", () => ({
    postMessage: vi.fn(),
    getState: () => undefined,
    setState: vi.fn(),
  }));
  await import("../../src/webview/workspaceSearch.js");

  const forwarded = vi.fn();
  const form = document.querySelector("#form");
  expect(form).not.toBeNull();
  form?.addEventListener("keydown", forwarded);
  for (const selector of ["#query", "#replacement", "#include", "#exclude"]) {
    const field = document.querySelector(selector);
    expect(field).not.toBeNull();
    for (const combo of [
      { key: "z", ctrlKey: true },
      { key: "y", ctrlKey: true },
      { key: "Z", metaKey: true, shiftKey: true },
    ]) {
      const event = new KeyboardEvent("keydown", { ...combo, bubbles: true, cancelable: true });
      field?.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    }
  }
  expect(forwarded).not.toHaveBeenCalled();
  document
    .querySelector("#query")
    ?.dispatchEvent(new KeyboardEvent("keydown", { key: "z", bubbles: true }));
  expect(forwarded).toHaveBeenCalledOnce();
});

it("defers IME queries, suppresses stale results and opens a matching ordinal", async () => {
  vi.useFakeTimers();
  mountForm(false);
  const post = vi.fn<(message: Record<string, unknown>) => void>();
  const save = vi.fn();
  vi.stubGlobal("acquireVsCodeApi", () => ({
    postMessage: post,
    getState: () => undefined,
    setState: save,
  }));
  await import("../../src/webview/workspaceSearch.js");

  const input = document.querySelector("textarea");
  if (!input) throw new Error("Missing search input");
  input.dispatchEvent(new CompositionEvent("compositionstart"));
  input.value = "日本";
  input.dispatchEvent(new Event("input"));
  await vi.advanceTimersByTimeAsync(300);
  expect(post.mock.calls.some(([message]) => message["kind"] === "query")).toBe(false);
  input.dispatchEvent(new CompositionEvent("compositionend"));
  await vi.advanceTimersByTimeAsync(300);
  const first = post.mock.calls.at(-1)?.[0];
  expect(first).toMatchObject({ kind: "query", search: "日本", openOnly: true });
  const scope = document.querySelector<HTMLSelectElement>("#scope-select");
  expect(scope?.options[0]?.disabled).toBe(true);
  const details = document.querySelector<HTMLDivElement>("#details");
  const detailsButton = document.querySelector<HTMLButtonElement>("#toggle-details");
  expect(scope?.closest("#details")).toBe(details);
  expect(details?.hidden).toBe(true);
  expect(detailsButton?.dataset["active"]).toBe("false");
  const postScope = (hasWorkspace: boolean, rootsChanged = false): void => {
    window.dispatchEvent(
      new MessageEvent("message", { data: { kind: "scope", hasWorkspace, rootsChanged } }),
    );
  };
  postScope(true);
  await vi.advanceTimersByTimeAsync(300);
  expect(post.mock.calls.at(-1)?.[0]).toMatchObject({ kind: "query", openOnly: false });
  expect(scope?.value).toBe("workspace");
  const previousQuery = post.mock.calls.at(-1)?.[0];
  postScope(true, true);
  await vi.advanceTimersByTimeAsync(300);
  expect(post.mock.calls.at(-1)?.[0]).toMatchObject({ kind: "query", openOnly: false });
  expect(post.mock.calls.at(-1)?.[0]?.["id"]).not.toBe(previousQuery?.["id"]);
  if (!scope) throw new Error("Missing scope");
  detailsButton?.click();
  expect(details?.hidden).toBe(false);
  expect(detailsButton?.getAttribute("aria-expanded")).toBe("true");
  scope.value = "open";
  scope.dispatchEvent(new Event("change"));
  detailsButton?.click();
  expect(details?.hidden).toBe(true);
  expect(detailsButton?.getAttribute("aria-expanded")).toBe("false");
  expect(detailsButton?.dataset["active"]).toBe("true");
  postScope(false);
  expect(detailsButton?.dataset["active"]).toBe("false");
  postScope(true);
  expect(detailsButton?.dataset["active"]).toBe("true");
  await vi.advanceTimersByTimeAsync(300);
  expect(scope.value).toBe("open");
  expect(post.mock.calls.at(-1)?.[0]).toMatchObject({ kind: "query", openOnly: true });
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ scopePreference: "open" }));

  input.value = "日本語";
  input.dispatchEvent(new Event("input"));
  await vi.advanceTimersByTimeAsync(300);
  const second = post.mock.calls.at(-1)?.[0];
  const hit = {
    startLine: 1,
    startColumn: 0,
    endLine: 1,
    endColumn: 3,
    previewColumn: 0,
    preview: "日本語",
  };
  for (const data of [
    { kind: "file", id: first?.["id"], index: 0, label: "stale.md", hits: [hit] },
    { kind: "file", id: second?.["id"], index: 1, label: "<img src=x>.md", hits: [hit] },
  ])
    window.dispatchEvent(new MessageEvent("message", { data }));
  expect(document.querySelector("#results")?.textContent).not.toContain("stale.md");
  expect(document.querySelector("#results img")).toBeNull();
  expect(document.querySelector("summary")?.textContent).toContain("<img src=x>.md");
  expect(document.querySelector("mark")?.textContent).toBe("日本語");
  const match = document.querySelector<HTMLButtonElement>(".match");
  match?.click();
  expect(match?.getAttribute("aria-current")).toBe("true");
  const toggleReplace = document.querySelector<HTMLButtonElement>("#toggle-replace");
  toggleReplace?.click();
  expect(toggleReplace?.getAttribute("aria-expanded")).toBe("true");
  const replaceField = document.querySelector<HTMLInputElement>("#replacement");
  const regularEnter = new KeyboardEvent("keydown", { key: "Enter", cancelable: true });
  const imeEnter = new KeyboardEvent("keydown", {
    key: "Enter",
    cancelable: true,
    isComposing: true,
  });
  replaceField?.dispatchEvent(regularEnter);
  replaceField?.dispatchEvent(imeEnter);
  expect(regularEnter.defaultPrevented).toBe(true);
  expect(imeEnter.defaultPrevented).toBe(false);
  const toggleDetails = document.querySelector<HTMLButtonElement>("#toggle-details");
  toggleDetails?.click();
  expect(document.querySelector("#details")?.hasAttribute("hidden")).toBe(false);
  expect(post).toHaveBeenLastCalledWith({ kind: "open", id: second?.["id"], file: 1, hit: 0 });
  document.querySelector<HTMLButtonElement>(".preview")?.click();
  expect(post).toHaveBeenLastCalledWith(
    expect.objectContaining({ kind: "preview", file: 1, replacement: "" }),
  );
  const button = document.querySelector<HTMLButtonElement>(".match-row .apply-replace");
  const all = document.querySelector<HTMLButtonElement>("#replace-all");
  expect(button?.disabled).toBe(true);
  window.dispatchEvent(
    new MessageEvent("message", {
      data: {
        kind: "done",
        id: second?.["id"],
        summary: "partial",
        canReplace: true,
        canReplaceAll: false,
      },
    }),
  );
  expect(all?.disabled).toBe(true);
  expect(button?.disabled).toBe(false);
  button?.click();
  expect(document.activeElement).toBe(button);
  expect(post).toHaveBeenLastCalledWith(
    expect.objectContaining({
      kind: "replace",
      scope: "hit",
      id: second?.["id"],
      file: 1,
      hit: 0,
    }),
  );
  window.dispatchEvent(
    new MessageEvent("message", {
      data: { kind: "replace-working", id: second?.["id"] },
    }),
  );
  expect(button?.disabled).toBe(true);
});

it("preserves the legacy explicit Open Editors filter before restoring a saved query", async () => {
  vi.useFakeTimers();
  mountForm(true);
  const post = vi.fn<(message: Record<string, unknown>) => void>();
  vi.stubGlobal("acquireVsCodeApi", () => ({
    postMessage: post,
    getState: () => ({
      search: "needle",
      include: "",
      exclude: "",
      noIgnore: false,
      openOnly: true,
      pressed: [],
    }),
    setState: vi.fn(),
  }));
  await import("../../src/webview/workspaceSearch.js");
  await vi.advanceTimersByTimeAsync(300);
  expect(document.querySelector<HTMLSelectElement>("#scope-select")?.value).toBe("open");
  expect(post.mock.calls.filter(([message]) => message["kind"] === "query")).toEqual([
    [expect.objectContaining({ search: "needle", openOnly: true })],
  ]);
});

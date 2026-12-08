// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("defers IME queries, suppresses stale results and opens a matching ordinal", async () => {
  vi.useFakeTimers();
  document.body.innerHTML =
    '<form id="form"><textarea id="query"></textarea>' +
    '<input id="include"><input id="exclude"><input id="ignore" type="checkbox" checked>' +
    '<input id="openOnly" type="checkbox"><button id="clear"></button></form>' +
    '<details id="replace-section"><input id="replacement"><input id="preserve"><button id="replace-all" disabled></button></details>' +
    '<p id="status" data-searching="Searching" data-preview="Preview"></p><div id="results"></div>' +
    '<button id="more" hidden></button>';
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
  expect(first).toMatchObject({ kind: "query", search: "日本" });
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ search: "日本" }));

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
  document.querySelector<HTMLButtonElement>(".match")?.click();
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

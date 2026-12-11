import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkspaceReplacementLease } from "../../src/extension/editor/WorkspaceReplacementLease.js";

const who = { documentUri: "file:///fixture.md", sessionId: "session", controllerId: "controller" };

afterEach(() => {
  vi.useRealTimers();
});

describe("workspace replacement controller lease", () => {
  it("requires exact token and version and invalidates on release", async () => {
    const posted: object[] = [];
    const hold = new WorkspaceReplacementLease((message) => {
      posted.push(message);
      return Promise.resolve(true);
    });
    const pending = hold.acquire(who, 4, new AbortController().signal);
    const initial = posted[0];
    if (!initial || !("token" in initial) || typeof initial.token !== "string")
      throw new Error("missing token");
    hold.acknowledge(who.controllerId, initial.token, 3, true);
    expect(hold.locked).toBe(true);
    hold.acknowledge(who.controllerId, initial.token, 4, true);
    const lease = await pending;
    expect(lease?.valid()).toBe(true);
    lease?.dispose();
    expect(lease?.valid()).toBe(false);
    await Promise.resolve();
    expect(posted.at(-1)).toMatchObject({ kind: "workspace-replace-unlock", token: initial.token });
  });

  it("times out without permission for an inactive controller", async () => {
    vi.useFakeTimers();
    const post = vi.fn(() => Promise.resolve(true));
    const hold = new WorkspaceReplacementLease(post);
    const pending = hold.acquire(who, 4, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(751);
    expect(await pending).toBeUndefined();
    expect(hold.locked).toBe(false);
    expect(post).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: "workspace-replace-unlock" }),
    );
  });
});

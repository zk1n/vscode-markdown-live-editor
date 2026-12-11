import { describe, expect, it } from "vitest";

import { PendingEditQueue } from "../../src/webview/pendingEditQueue.js";

describe("PendingEditQueue", () => {
  it("drops a queued reversion when the latest text matches the in-flight target", () => {
    const queue = new PendingEditQueue("A");
    queue.queue("B");
    expect(queue.takeNext()).toBe("B");
    queue.queue("A");
    expect(queue.pendingTarget).toBe("A");
    queue.queue("B");
    expect(queue.hasPending).toBe(false);
    queue.acknowledge("B");
    expect(queue.takeNext()).toBeUndefined();
    expect(queue.authority).toBe("B");
  });

  it("retains a pending-only exact target until the controller takes it in flight", () => {
    const queue = new PendingEditQueue("- ");

    queue.queue("- a");

    expect(queue.hasPending).toBe(true);
    expect(queue.hasInFlight).toBe(false);
    expect(queue.pendingTarget).toBe("- a");
    expect(queue.inFlightTarget).toBeUndefined();

    expect(queue.takeNext()).toBe("- a");
    expect(queue.hasPending).toBe(false);
    expect(queue.hasInFlight).toBe(true);
    expect(queue.inFlightTarget).toBe("- a");
  });
});

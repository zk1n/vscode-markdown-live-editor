import { randomUUID } from "node:crypto";
import { PROTOCOL_VERSION } from "../../protocol/messages.js";
import type { RichIdentity } from "../../protocol/richMessages.js";

export interface ReplacementLease {
  valid(): boolean;
  dispose(): void;
}

interface Holder {
  readonly token: string;
  readonly identity: RichIdentity;
  readonly version: number;
  readonly settle: (accepted: boolean) => void;
  accepted: boolean;
}

export class WorkspaceReplacementLease {
  private holder: Holder | undefined;
  private releasePending: Holder | undefined;

  constructor(
    private readonly post: (message: object) => PromiseLike<boolean>,
    private readonly readVersion?: () => number,
  ) {}

  get locked(): boolean {
    return this.holder !== undefined || this.releasePending !== undefined;
  }

  async acquire(
    identity: Omit<RichIdentity, "protocolVersion">,
    version: number,
    signal: AbortSignal,
  ): Promise<ReplacementLease | undefined> {
    if (signal.aborted || this.locked) return;
    const token = randomUUID();
    const full = { ...identity, protocolVersion: PROTOCOL_VERSION };
    let settle: (value: boolean) => void = () => undefined;
    const acknowledged = new Promise<boolean>((resolve) => {
      settle = resolve;
    });
    const holder: Holder = { token, identity: full, version, settle, accepted: false };
    this.holder = holder;
    const stop = (): void => {
      this.release(holder);
    };
    const timeout = setTimeout(stop, 750);
    signal.addEventListener("abort", stop, { once: true });
    try {
      void Promise.resolve(
        this.post({ ...full, kind: "workspace-replace-lock", token, version }),
      ).then((delivered) => {
        if (!delivered) stop();
      }, stop);
      if (!(await acknowledged) || this.holder !== holder) {
        stop();
        return;
      }
      signal.throwIfAborted();
      const expiry = performance.now() + 1500;
      return {
        valid: () => this.holder === holder && holder.accepted && performance.now() <= expiry,
        dispose: stop,
      };
    } catch {
      stop();
      return undefined;
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener("abort", stop);
    }
  }

  acknowledge(controllerId: string, token: string, version: number, accepted: boolean): void {
    const holder = this.holder;
    if (
      holder?.token !== token ||
      holder.identity.controllerId !== controllerId ||
      holder.version !== version ||
      holder.accepted
    )
      return;
    holder.accepted = accepted;
    holder.settle(accepted);
  }

  dispose(): void {
    if (this.holder) this.release(this.holder);
  }

  private release(holder: Holder): void {
    if (this.holder !== holder) return;
    this.holder = undefined;
    holder.settle(false);
    this.releasePending = holder;
    this.retryUnlock();
  }

  controllerChanged(): void {
    if (this.holder) this.release(this.holder);
    // The old controller cannot edit after a new generation is established.
    this.releasePending = undefined;
  }

  retryUnlock(): void {
    const holder = this.releasePending;
    if (!holder) return;
    void Promise.resolve()
      .then(() =>
        this.post({
          ...holder.identity,
          kind: "workspace-replace-unlock",
          token: holder.token,
          version: this.readVersion?.() ?? holder.version,
        }),
      )
      .then((delivered) => {
        if (delivered && this.releasePending === holder) this.releasePending = undefined;
      })
      .catch(() => undefined);
  }
}

import { Worker } from "node:worker_threads";
import type {
  WorkspaceFileSearchResult,
  WorkspaceReplacementPreview,
} from "../../core/search/searchPlan.js";
import type { WorkspaceMatchJob, WorkspacePreviewJob } from "./matchWorker.js";

const DEFAULT_TIMEOUT_MS = 2_000;

/** One isolated worker per search; submit only one file at a time. */
export class WorkspaceMatcher {
  #worker: Worker | undefined;
  #busy = false;

  constructor(private readonly entryPoint: string) {}

  match(
    job: WorkspaceMatchJob,
    signal: AbortSignal,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  ): Promise<WorkspaceFileSearchResult> {
    return this.#send(job, signal, timeoutMs, { hits: [], truncated: false, error: "timeout" });
  }

  preview(job: WorkspacePreviewJob, signal: AbortSignal): Promise<WorkspaceReplacementPreview> {
    return this.#send(job, signal, DEFAULT_TIMEOUT_MS, { kind: "rejected", reason: "limit" });
  }

  async #send<Result>(
    job: WorkspaceMatchJob | WorkspacePreviewJob,
    signal: AbortSignal,
    timeoutMs: number,
    timeout: Result,
  ): Promise<Result> {
    signal.throwIfAborted();
    if (this.#busy) throw new Error("Workspace matcher already has an active job");
    const worker = (this.#worker ??= this.#start());
    this.#busy = true;
    try {
      return await new Promise((resolve, reject) => {
        const clean = (): void => {
          clearTimeout(timer);
          worker.off("message", onMessage);
          worker.off("error", onError);
          worker.off("exit", onExit);
          signal.removeEventListener("abort", onAbort);
        };
        const onMessage = (result: Result): void => {
          clean();
          resolve(result);
        };
        const onError = (error: unknown): void => {
          clean();
          this.dispose();
          reject(
            error instanceof Error
              ? error
              : new Error("Workspace matching stopped", { cause: error }),
          );
        };
        const onExit = (code: number): void => {
          onError(new Error(`Workspace matcher exited: ${String(code)}`));
        };
        const onAbort = (): void => {
          onError(signal.reason);
        };
        const timer = setTimeout(() => {
          clean();
          this.dispose();
          resolve(timeout);
        }, timeoutMs);

        worker.once("message", onMessage);
        worker.once("error", onError);
        worker.once("exit", onExit);
        signal.addEventListener("abort", onAbort, { once: true });
        try {
          worker.postMessage(job);
        } catch (error) {
          onError(error);
        }
      });
    } finally {
      this.#busy = false;
    }
  }

  #start(): Worker {
    const worker = new Worker(this.entryPoint);
    const forget = (): void => {
      if (this.#worker === worker) this.#worker = undefined;
    };
    worker.on("error", forget);
    worker.once("exit", forget);
    return worker;
  }

  dispose(): void {
    const worker = this.#worker;
    this.#worker = undefined;
    if (worker) {
      void worker.terminate().catch(() => undefined);
    }
  }
}

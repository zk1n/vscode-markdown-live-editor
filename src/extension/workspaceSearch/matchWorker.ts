import { parentPort } from "node:worker_threads";
import { planWorkspaceFileSearch, type SearchOptions } from "../../core/search/searchPlan.js";

export interface WorkspaceMatchJob {
  readonly source: string;
  readonly options: Omit<SearchOptions, "replace">;
  readonly limit: number;
}

const port = parentPort;
if (port !== null) {
  port.on("message", (job: WorkspaceMatchJob) => {
    port.postMessage(planWorkspaceFileSearch(job.source, job.options, job.limit));
  });
}

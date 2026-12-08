import { parentPort } from "node:worker_threads";
import {
  planWorkspaceFileSearch,
  planWorkspaceReplacementPreview,
  type ReplacementPreviewOptions,
  type SearchOptions,
} from "../../core/search/searchPlan.js";

export interface WorkspaceMatchJob {
  readonly source: string;
  readonly options: Omit<SearchOptions, "replace">;
  readonly limit: number;
}

export interface WorkspacePreviewJob {
  readonly source: string;
  readonly preview: ReplacementPreviewOptions;
}

type WorkspaceWorkerJob = WorkspaceMatchJob | WorkspacePreviewJob;

const port = parentPort;
if (port !== null) {
  port.on("message", (job: WorkspaceWorkerJob) => {
    port.postMessage(
      "preview" in job
        ? planWorkspaceReplacementPreview(job.source, job.preview)
        : planWorkspaceFileSearch(job.source, job.options, job.limit),
    );
  });
}

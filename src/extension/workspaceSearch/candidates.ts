import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { isAbsolute, relative, resolve, sep } from "node:path";

export interface CandidateScope {
  readonly cwd: string;
  readonly follow: boolean;
  readonly useIgnore: boolean;
  readonly useGlobalIgnore: boolean;
  readonly useParentIgnore: boolean;
  readonly globs: readonly string[];
}

export function candidateArgs(scope: CandidateScope): string[] {
  return [
    "--files",
    "--null",
    "--hidden",
    "--no-config",
    "--no-require-git",
    ...(scope.follow ? ["--follow"] : []),
    ...(scope.useIgnore
      ? [
          ...(scope.useGlobalIgnore ? [] : ["--no-ignore-global"]),
          ...(scope.useParentIgnore ? [] : ["--no-ignore-parent"]),
        ]
      : ["--no-ignore"]),
    ...scope.globs.flatMap((glob) => ["--glob", glob]),
    "--",
    ".",
  ];
}

/** Validate returned paths without resolving intentional, opted-in symlinks. */
export function candidatePath(root: string, name: string): string | undefined {
  if (isAbsolute(name)) return;
  const file = resolve(root, name);
  const part = relative(root, file);
  if (!part || part === ".." || part.startsWith(".." + sep) || isAbsolute(part)) return;
  return file;
}

export async function* findCandidates(
  binary: string,
  scope: CandidateScope,
  signal: AbortSignal,
): AsyncGenerator<string> {
  signal.throwIfAborted();
  const child = spawn(binary, candidateArgs(scope), {
    cwd: scope.cwd,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    shell: false,
  });
  // ripgrep reports a skipped cycle as exit 2 even when other files were listed.
  // Do not mistake unrelated (possibly incomplete) listings for that case.
  const errors = { loop: false, other: false };
  const diagnostics = createInterface({ input: child.stderr, crlfDelay: Infinity });
  diagnostics.on("line", (line) => {
    if (line.startsWith("rg: File system loop found: ")) errors.loop = true;
    else if (line.trim()) errors.other = true;
  });
  const diagnosticsDone = new Promise<void>((done) => diagnostics.once("close", done));
  let failure: Error | undefined;
  const finished = new Promise<number | null>((done) => {
    child.once("error", (error) => {
      failure = error;
    });
    child.once("close", done);
  });
  const abort = (): void => {
    child.kill();
  };
  signal.addEventListener("abort", abort, { once: true });
  let pending = Buffer.alloc(0);
  const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  try {
    for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
      signal.throwIfAborted();
      const bytes = Buffer.concat([pending, chunk]);
      let from = 0;
      for (let end = bytes.indexOf(0); end >= 0; end = bytes.indexOf(0, from)) {
        const entry = bytes.subarray(from, end);
        from = end + 1;
        let name: string;
        try {
          name = decode.decode(entry);
        } catch {
          // A non-UTF8 filesystem entry cannot round-trip through a VS Code URI.
          continue;
        }
        const path = candidatePath(scope.cwd, name);
        if (path !== undefined) yield path;
      }
      pending = Buffer.from(bytes.subarray(from));
      if (pending.length > 65536) throw new Error("Invalid ripgrep file listing");
    }
    const code = await finished;
    await diagnosticsDone;
    signal.throwIfAborted();
    if (failure !== undefined) throw failure;
    const cyclesOnly = scope.follow && code === 2 && errors.loop && !errors.other;
    if ((code !== 0 && code !== 1 && !cyclesOnly) || pending.length !== 0)
      throw new Error("ripgrep could not finish listing files");
  } finally {
    signal.removeEventListener("abort", abort);
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await finished;
    diagnostics.close();
  }
}

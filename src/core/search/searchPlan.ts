import { EditorState } from "@codemirror/state";
import { SearchQuery } from "@codemirror/search";

export interface SearchOptions {
  search: string;
  replace: string;
  caseSensitive: boolean;
  wholeWord: boolean;
  regexp: boolean;
}
export interface SearchRequest {
  text: string;
  options: SearchOptions;
  scope?: { from: number; to: number };
}
export interface SearchMatch {
  from: number;
  to: number;
  insert: string;
}
export interface SearchResult {
  matches: readonly SearchMatch[];
  error?: "invalid" | "limit" | "timeout" | "unavailable";
}

const MAX_SOURCE_LENGTH = 5_000_000;
const MAX_SEARCH_LENGTH = 10_000;
const MAX_EDITOR_RESULTS = 10_000;
export const MAX_WORKSPACE_RESULTS = 20_000;

interface BoundedSearchResult extends SearchResult {
  readonly truncated?: true;
}

/** Existing in-editor contract: never expose a partial set for Replace All. */
export function planSearch(request: SearchRequest): SearchResult {
  const result = planBoundedSearch(request, MAX_EDITOR_RESULTS);
  return result.truncated ? { matches: [], error: "limit" } : result;
}

/** CodeMirror owns matching and word semantics. Run off the UI/extension-host thread. */
function planBoundedSearch(
  request: SearchRequest,
  maxResults: number,
  existingState?: EditorState,
  preview?: { readonly preserveCase: boolean; readonly maxInsert: number },
): BoundedSearchResult {
  if (request.text.length > MAX_SOURCE_LENGTH || request.options.search.length > MAX_SEARCH_LENGTH)
    return { matches: [], error: "limit" };
  const query = new SearchQuery({ ...request.options, literal: true });
  if (!query.search) return { matches: [] };
  if (!query.valid) return { matches: [], error: "invalid" };
  const state = existingState ?? EditorState.create({ doc: request.text });
  const matches: SearchMatch[] = [];
  let inserted = 0;
  // Search the original document and filter whole matches, so selection boundaries
  // do not manufacture regex anchors/lookbehind or split a word.
  const cursor = query.getCursor(state);
  for (let result = cursor.next(); !result.done; result = cursor.next()) {
    const { from, to } = result.value;
    if (request.scope && (from < request.scope.from || to > request.scope.to)) continue;
    if (matches.length >= maxResults) return { matches, truncated: true };
    const captures: unknown = Reflect.get(result.value, "match");
    const groups = Array.isArray(captures)
      ? captures.map((part: unknown) => (typeof part === "string" ? part : ""))
      : [];
    const replacement =
      preview?.preserveCase === true
        ? matchReplacementCase(state.doc.sliceString(from, to), query.replace)
        : query.replace;
    const insert = query.regexp
      ? expandReplacement(
          replacement,
          groups,
          preview === undefined ? Infinity : preview.maxInsert - inserted,
        )
      : replacement;
    if (insert === undefined) return { matches: [], error: "limit" };
    if (preview !== undefined && (inserted += insert.length) > preview.maxInsert)
      return { matches: [], error: "limit" };
    matches.push({ from, to, insert });
  }
  return { matches };
}

/** CodeMirror replacement syntax: $$, $&, $1..$99. Unmatched captures are empty. */
function expandReplacement(
  replacement: string,
  groups: readonly string[],
  budget: number,
): string | undefined {
  const pieces: string[] = [];
  let position = 0;
  let size = 0;
  for (const found of replacement.matchAll(/\$([$&]|\d+)/gu)) {
    const token = found[1] ?? "";
    let value = found[0];
    if (token === "$") value = "$";
    else if (token === "&") value = groups[0] ?? "";
    else {
      for (let length = Math.min(token.length, 2); length > 0; length--) {
        const index = Number(token.slice(0, length));
        if (index > 0 && index < groups.length) {
          value = (groups[index] ?? "") + token.slice(length);
          break;
        }
      }
    }
    const literal = replacement.slice(position, found.index);
    size += literal.length + value.length;
    if (size > budget) return;
    pieces.push(literal, value);
    position = found.index + found[0].length;
  }
  const tail = replacement.slice(position);
  if (size + tail.length > budget) return;
  pieces.push(tail);
  return pieces.join("");
}

export function isSearchResult(value: unknown, length: number): value is SearchResult {
  if (
    value === null ||
    typeof value !== "object" ||
    !("matches" in value) ||
    !Array.isArray(value.matches)
  )
    return false;
  if (
    "error" in value &&
    !["invalid", "limit", "timeout", "unavailable"].includes(String(value.error))
  )
    return false;
  let previous = 0;
  return (
    value.matches.length <= MAX_EDITOR_RESULTS &&
    value.matches.every((match: unknown) => {
      if (
        match === null ||
        typeof match !== "object" ||
        !("from" in match) ||
        !("to" in match) ||
        !("insert" in match) ||
        typeof match.from !== "number" ||
        typeof match.to !== "number" ||
        typeof match.insert !== "string" ||
        !Number.isSafeInteger(match.from) ||
        !Number.isSafeInteger(match.to) ||
        match.from < previous ||
        match.to < match.from ||
        match.to > length
      )
        return false;
      previous = match.to;
      return true;
    })
  );
}

export interface WorkspaceSearchHit {
  readonly from: number;
  readonly to: number;
  readonly startLine: number;
  readonly startColumn: number;
  readonly endLine: number;
  readonly endColumn: number;
  readonly preview: string;
  readonly previewColumn: number;
}

export interface WorkspaceFileSearchResult {
  readonly hits: readonly WorkspaceSearchHit[];
  readonly truncated: boolean;
  readonly error?: SearchResult["error"];
}

/** Display results are read-only and carry LF/UTF-16 coordinates, never replacement text. */
export function planWorkspaceFileSearch(
  source: string,
  options: Omit<SearchOptions, "replace">,
  limit: number,
): WorkspaceFileSearchResult {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_WORKSPACE_RESULTS)
    throw new RangeError("Invalid workspace search result budget");
  if (source.length > MAX_SOURCE_LENGTH) return { hits: [], truncated: false, error: "limit" };
  // CodeMirror uses LF positions; use the identical document model for previews.
  const state = EditorState.create({ doc: source });
  const document = state.doc;
  const result = planBoundedSearch(
    { text: source, options: { ...options, replace: "" } },
    limit,
    state,
  );
  const hits = result.matches.map(({ from, to }) => {
    const first = document.lineAt(from);
    const last = document.lineAt(to);
    const startColumn = from - first.from;
    const previewColumn = Math.max(0, startColumn - 40);
    return {
      from,
      to,
      startLine: first.number - 1,
      startColumn,
      endLine: last.number - 1,
      endColumn: to - last.from,
      preview: first.text.slice(previewColumn, previewColumn + 160),
      previewColumn,
    };
  });
  return {
    hits,
    truncated: result.truncated === true,
    ...(result.error === undefined ? {} : { error: result.error }),
  };
}

function matchReplacementCase(matched: string, replacement: string): string {
  const splitWith = (separator: string): boolean =>
    matched.includes(separator) &&
    replacement.includes(separator) &&
    matched.split(separator).length === replacement.split(separator).length;
  const hyphen = splitWith("-");
  const underscore = splitWith("_");
  if (hyphen !== underscore) {
    const separator = hyphen ? "-" : "_";
    const parts = matched.split(separator);
    return replacement
      .split(separator)
      .map((part, index) => matchReplacementCase(parts[index] ?? "", part))
      .join(separator);
  }
  if (!matched || !replacement) return replacement;
  if (matched === matched.toUpperCase()) return replacement.toUpperCase();
  if (matched === matched.toLowerCase()) return replacement.toLowerCase();
  const initial = matched.charAt(0);
  const first = replacement.charAt(0);
  if (initial !== initial.toLowerCase()) return first.toUpperCase() + replacement.slice(1);
  if (initial !== initial.toUpperCase()) return first.toLowerCase() + replacement.slice(1);
  return replacement;
}

export type WorkspaceReplacementPreview =
  | { readonly kind: "preview"; readonly edits: readonly SearchMatch[]; readonly afterLf: string }
  | { readonly kind: "rejected"; readonly reason: "invalid" | "stale" | "limit" };

export interface ReplacementPreviewOptions {
  readonly options: SearchOptions;
  readonly preserveCase: boolean;
  /** Positions are from the precise source snapshot that will be previewed. */
  readonly selected?: readonly { readonly from: number; readonly to: number }[];
  readonly limit?: number;
}

/** Only builds a diff preview; this does not authorize or apply a WorkspaceEdit. */
export function planWorkspaceReplacementPreview(
  source: string,
  { options, preserveCase, selected, limit = MAX_WORKSPACE_RESULTS }: ReplacementPreviewOptions,
): WorkspaceReplacementPreview {
  const maxInsert = MAX_SOURCE_LENGTH;
  if (
    options.replace.length > MAX_SEARCH_LENGTH ||
    source.length > MAX_SOURCE_LENGTH ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MAX_WORKSPACE_RESULTS ||
    (selected !== undefined && selected.length > limit)
  )
    return { kind: "rejected", reason: "limit" };
  const state = EditorState.create({ doc: source });
  const planned = planBoundedSearch({ text: source, options }, limit, state, {
    preserveCase,
    maxInsert,
  });
  if (planned.error === "invalid") return { kind: "rejected", reason: "invalid" };
  if (planned.truncated === true || planned.error !== undefined)
    return { kind: "rejected", reason: "limit" };
  const key = ({ from, to }: { from: number; to: number }): string =>
    String(from) + ":" + String(to);
  const wanted = selected === undefined ? undefined : new Set(selected.map(key));
  const edits =
    wanted === undefined
      ? planned.matches
      : planned.matches.filter((edit) => wanted.has(key(edit)));
  if (wanted !== undefined && (wanted.size !== selected?.length || edits.length !== wanted.size))
    return { kind: "rejected", reason: "stale" };
  const pieces: string[] = [];
  let position = 0;
  for (const edit of edits) {
    if (edit.from < position) return { kind: "rejected", reason: "stale" };
    pieces.push(state.doc.sliceString(position, edit.from), edit.insert.replace(/\r\n?/gu, "\n"));
    position = edit.to;
  }
  pieces.push(state.doc.sliceString(position));
  return { kind: "preview", edits, afterLf: pieces.join("") };
}

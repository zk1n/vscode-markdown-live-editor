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
): BoundedSearchResult {
  if (request.text.length > MAX_SOURCE_LENGTH || request.options.search.length > MAX_SEARCH_LENGTH)
    return { matches: [], error: "limit" };
  const query = new SearchQuery({ ...request.options, literal: true });
  if (!query.search) return { matches: [] };
  if (!query.valid) return { matches: [], error: "invalid" };
  const state = existingState ?? EditorState.create({ doc: request.text });
  const matches: SearchMatch[] = [];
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
    const insert = query.regexp ? expandReplacement(query.replace, groups) : query.replace;
    matches.push({ from, to, insert });
  }
  return { matches };
}

/** CodeMirror replacement syntax: $$, $&, $1..$99. Unmatched captures are empty. */
function expandReplacement(replacement: string, groups: readonly string[]): string {
  return replacement.replace(/\$([$&]|\d+)/g, (literal: string, token: string) => {
    if (token === "$") return "$";
    if (token === "&") return groups[0] ?? "";
    for (let length = token.length; length > 0; length--) {
      const index = Number(token.slice(0, length));
      if (index > 0 && index < groups.length) return (groups[index] ?? "") + token.slice(length);
    }
    return literal;
  });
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

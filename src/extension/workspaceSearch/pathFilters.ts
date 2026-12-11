import { posix } from "node:path";

export interface SearchFilters {
  readonly include: string;
  readonly exclude: string;
}

export function splitGlobs(value: string): string[] {
  const result: string[] = [];
  let depth = 0;
  let inBracket = false;
  let start = 0;
  for (let i = 0; i <= value.length; i++) {
    const char = value[i];
    if (char === "[") inBracket = true;
    else if (char === "]") inBracket = false;
    else if (!inBracket && char === "{") depth++;
    else if (!inBracket && char === "}") depth = Math.max(0, depth - 1);
    if (i === value.length || (char === "," && !inBracket && depth === 0)) {
      const part = value.slice(start, i).trim();
      if (part) result.push(part);
      start = i + 1;
    }
  }
  return result;
}

export function createPathFilter({
  include,
  exclude,
}: SearchFilters): (pathname: string, rootName?: string) => boolean {
  const positive = splitGlobs(include);
  const negative = splitGlobs(exclude);
  function matches(pattern: string, relative: string, rootName?: string): boolean {
    const normalized = pattern.replaceAll("\\", "/").replace(/\/$/u, "");
    const anchored = normalized.startsWith("./");
    const glob = anchored ? normalized.slice(2) : "**/" + normalized;
    const parts = relative.split("/");
    for (let n = 1; n <= parts.length; n++) {
      const prefix = parts.slice(0, n).join("/");
      if (posix.matchesGlob(prefix, glob)) return true;
      if (anchored && rootName && posix.matchesGlob(rootName + "/" + prefix, glob)) return true;
    }
    return false;
  }
  return (pathname, rootName) =>
    (positive.length === 0 || positive.some((entry) => matches(entry, pathname, rootName))) &&
    !negative.some((entry) => matches(entry, pathname, rootName));
}

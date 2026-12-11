import { posix } from "node:path";

type ExcludeSettings = Readonly<Record<string, unknown>>;

export interface ConfiguredExcludes {
  readonly globs: readonly string[];
  readonly conditional: readonly { readonly pattern: string; readonly when: string }[];
}
export function configuredExcludes(
  files: ExcludeSettings,
  search: ExcludeSettings,
): ConfiguredExcludes {
  const globs: string[] = [];
  const conditional: { readonly pattern: string; readonly when: string }[] = [];
  for (const [pattern, value] of Object.entries({ ...files, ...search })) {
    if (value === true) {
      globs.push("!" + pattern, "!" + pattern.replace(/\/$/u, "") + "/**");
    } else if (
      value !== null &&
      typeof value === "object" &&
      "when" in value &&
      typeof value.when === "string"
    ) {
      conditional.push({ pattern, when: value.when });
    }
  }
  return { globs, conditional };
}

export function conditionalExcludeSiblings(
  relativePath: string,
  rules: ConfiguredExcludes["conditional"],
): string[] {
  const filename = posix.basename(relativePath);
  const stem = filename.slice(0, filename.length - posix.extname(filename).length);
  return rules.flatMap(({ pattern, when }) => {
    if (!posix.matchesGlob(relativePath, pattern)) return [];
    const sibling = when.replaceAll("$(basename)", () => stem);
    // A sibling clause is a literal directory entry, never a path or a glob.
    return sibling && sibling !== "." && sibling !== ".." && !/[\\/]/u.test(sibling)
      ? [sibling]
      : [];
  });
}

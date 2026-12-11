/** @license picomatch
 * The MIT License (MIT)
 *
 * Copyright (c) 2017-present, Jon Schlinkert.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
 * THE SOFTWARE.
 */
import { posix } from "node:path";
import picomatch from "picomatch";

type ExcludeSettings = Readonly<Record<string, unknown>>;

interface ConditionalExclude {
  readonly matches: (path: string) => boolean;
  readonly when: string;
}

export interface ConfiguredExcludes {
  readonly globs: readonly string[];
  readonly conditional: readonly ConditionalExclude[];
}
export function configuredExcludes(
  files: ExcludeSettings,
  search: ExcludeSettings,
): ConfiguredExcludes {
  const globs: string[] = [];
  const conditional: ConditionalExclude[] = [];
  for (const [pattern, value] of Object.entries({ ...files, ...search })) {
    if (value === true) {
      globs.push("!" + pattern, "!" + pattern.replace(/\/$/u, "") + "/**");
    } else if (
      value !== null &&
      typeof value === "object" &&
      "when" in value &&
      typeof value.when === "string" &&
      pattern.length > 0 &&
      pattern.length <= 1024
    ) {
      conditional.push({
        matches: picomatch(pattern, {
          dot: true,
          nonegate: true,
          noextglob: true,
          windows: false,
          maxLength: 1024,
        }),
        when: value.when,
      });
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
  return rules.flatMap(({ matches, when }) => {
    if (!matches(relativePath)) return [];
    const sibling = when.replaceAll("$(basename)", () => stem);
    // A sibling clause is a literal directory entry, never a path or a glob.
    return sibling && sibling !== "." && sibling !== ".." && !/[\\/]/u.test(sibling)
      ? [sibling]
      : [];
  });
}

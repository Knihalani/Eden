/**
 * The `.gitignore` subset needed by the local file scanner, implemented here because Eden ships its servers with no
 * production npm dependency (D1705). This is not a general glob library: it follows gitignore's line, negation,
 * directory-only, anchoring and `*`/`?`/`**` rules for paths relative to the file containing the rules.
 */

export interface GitignoreRule {
  negative: boolean;
  directoryOnly: boolean;
  anchored: boolean;
  /** A trailing `**` matches contents without making its parent impossible to re-include beneath. */
  tailGlobstar: boolean;
  regex: RegExp;
}

function escapeRegExp(c: string): string {
  return c.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
}

function slashEscaped(line: string, at: number): boolean {
  let slashes = 0;
  for (let i = at - 1; i >= 0 && line[i] === "\\"; i--) slashes++;
  return slashes % 2 === 1;
}

function stripTrailingSpaces(line: string): string {
  let end = line.length;
  while (end > 0 && line[end - 1] === " " && !slashEscaped(line, end - 1)) end--;
  return line.slice(0, end);
}

/** Translate one gitignore glob (without its leading `!` or trailing `/`) to an anchored regex. */
function globRegex(pattern: string, directoryOnly: boolean): RegExp {
  let out = "^";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === "/" && pattern[i + 1] === "*" && pattern[i + 2] === "*") {
      let end = i + 3;
      while (pattern[end] === "*") end++;
      if (end === pattern.length) {
        out += directoryOnly ? "/.+" : "(?:/.*)?";
        i = end - 1;
        continue;
      }
      if (pattern[end] === "/") {
        out += "(?:/[^/]+)*";
        i = end - 1;
        continue;
      }
    }
    if (c === "\\") {
      if (i + 1 < pattern.length) out += escapeRegExp(pattern[++i]!);
      else out += "\\\\";
    } else if (c === "*") {
      if (pattern[i + 1] !== "*") {
        out += "[^/]*";
      } else {
        const before = i === 0 ? "" : pattern[i - 1];
        let end = i + 2;
        while (pattern[end] === "*") end++;
        const after = pattern[end] ?? "";
        if ((before === "" || before === "/") && (after === "" || after === "/")) {
          if (before === "" && after === "/") {
            out += "(?:[^/]+/)*";
            i = end; // consume the slash after `**/` too
          } else {
            out += ".*";
            i = end - 1;
          }
        } else {
          // `**` without both slash boundaries is two ordinary stars in gitignore.
          out += "[^/]*[^/]*";
          i = end - 1;
        }
      }
    } else if (c === "?") {
      out += "[^/]";
    } else if (c === "[") {
      let j = i + 1;
      if (pattern[j] === "!" || pattern[j] === "^") j++;
      if (pattern[j] === "]") j++;
      while (j < pattern.length) {
        if (pattern[j] === "\\" && j + 1 < pattern.length) j += 2;
        else if (pattern[j] === "]") break;
        else j++;
      }
      if (j >= pattern.length) {
        out += "\\[";
      } else {
        let body = pattern.slice(i + 1, j);
        const negated = body.startsWith("!") || body.startsWith("^");
        if (negated) body = body.slice(1);
        let escaped = "";
        for (let k = 0; k < body.length; k++) {
          const c = body[k] === "\\" && k + 1 < body.length ? body[++k]! : body[k]!;
          escaped += c.replace(/[\\\]\[]/g, "\\$&").replace(/\^/g, "\\^");
        }
        out += `[${negated ? "^" : ""}${escaped}]`;
        i = j;
      }
    } else {
      out += escapeRegExp(c);
    }
  }
  return new RegExp(`${out}$`);
}

/** Parse `.gitignore` text into ordered rules. Blank lines and comments have no rule; later rules override earlier
 * ones. */
export function parseGitignore(text: string): GitignoreRule[] {
  const rules: GitignoreRule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = stripTrailingSpaces(raw);
    if (!line || line.startsWith("#")) continue;
    const negative = line.startsWith("!");
    let pattern = negative ? line.slice(1) : line;
    if (!pattern) continue;
    const directoryOnly = pattern.endsWith("/");
    while (pattern.endsWith("/")) pattern = pattern.slice(0, -1);
    const leading = pattern.startsWith("/");
    while (pattern.startsWith("/")) pattern = pattern.slice(1);
    if (!pattern) continue;
    try {
      rules.push({
        negative,
        directoryOnly,
        anchored: leading || pattern.includes("/"),
        tailGlobstar: pattern === "**" || pattern.endsWith("/**"),
        regex: globRegex(pattern, directoryOnly),
      });
    } catch {
      // A malformed bracket expression invalidates only its own line, never the rest of the ignore file.
    }
  }
  return rules;
}

export function gitignoreDirectVerdict(
  rules: readonly GitignoreRule[],
  rel: string,
  isDirectory: boolean,
): { ignored: boolean; soft: boolean } | null {
  let matched: GitignoreRule | null = null;
  const basename = rel.slice(rel.lastIndexOf("/") + 1);
  for (const rule of rules) {
    if (rule.directoryOnly && !isDirectory) continue;
    const target = rule.anchored ? rel : basename;
    if (rule.regex.test(target)) matched = rule;
  }
  return matched ? { ignored: !matched.negative, soft: matched.tailGlobstar } : null;
}

export function gitignoreDirectMatch(
  rules: readonly GitignoreRule[],
  rel: string,
  isDirectory: boolean,
): boolean | null {
  return gitignoreDirectVerdict(rules, rel, isDirectory)?.ignored ?? null;
}

/** Whether one ordered rule set matches `rel`, including git's rule that an ignored parent directory ignores its
 * contents. */
export function gitignoreMatch(rules: readonly GitignoreRule[], rel: string, isDirectory: boolean): boolean | null {
  const parts = rel.split("/");
  for (let i = 1; i < parts.length; i++) {
    if (gitignoreDirectMatch(rules, parts.slice(0, i).join("/"), true) === true) return true;
  }
  return gitignoreDirectMatch(rules, rel, isDirectory);
}

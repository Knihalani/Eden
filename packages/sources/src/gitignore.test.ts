import { expect, test } from "bun:test";
import { gitignoreMatch, parseGitignore } from "./gitignore";

const ignored = (rules: string, path: string, isDirectory = false) =>
  gitignoreMatch(parseGitignore(rules), path, isDirectory) === true;

test("gitignore basename, anchoring, directory and globstar rules", () => {
  const cases: [string, string, boolean, boolean][] = [
    ["*.log", "a.log", false, true],
    ["*.log", "x/a.log", false, true],
    ["build/", "build", true, true],
    ["build/", "x/build", true, true],
    ["build/", "build/file", false, true],
    ["/build/", "x/build", true, false],
    ["docs/*.md", "docs/a.md", false, true],
    ["docs/*.md", "docs/x/a.md", false, false],
    ["docs/*.md", "x/docs/a.md", false, false],
    ["**/generated.md", "generated.md", false, true],
    ["**/generated.md", "x/y/generated.md", false, true],
    // A trailing `/**` matches everything inside the directory but never the directory itself: git still
    // traverses the base, which is what makes immediate-child negations effective.
    ["abc/**", "abc", true, false],
    ["abc/**", "abc/x/y", false, true],
    ["abc/**", "x/abc/x", false, false],
    ["a/**/b", "a/b", false, true],
    ["a/**/b", "a/x/y/b", false, true],
    ["a/**/b", "x/a/b", false, false],
    ["f?o.txt", "fao.txt", false, true],
    ["f[oa]o.txt", "foo.txt", false, true],
    ["f[!o]o.txt", "foo.txt", false, false],
    ["f[!o]o.txt", "fao.txt", false, true],
    ["f[a\\]]x.txt", "f]x.txt", false, true],
    ["f[a\\]]x.txt", "fax.txt", false, true],
  ];
  for (const [rules, path, isDirectory, want] of cases) expect(ignored(rules, path, isDirectory)).toBe(want);
});

test("gitignore comments, escapes and negation ordering", () => {
  expect(ignored("# comment\n*.log", "a.log")).toBe(true);
  expect(ignored("\\#hash", "#hash")).toBe(true);
  expect(ignored("\\!bang", "!bang")).toBe(true);
  expect(ignored("*.log\n!keep.log", "x/keep.log")).toBe(false);
  expect(ignored("*.log\n!keep.log", "x/drop.log")).toBe(true);
  expect(ignored("foo   ", "foo")).toBe(true);
  expect(ignored("foo\\ ", "foo ")).toBe(true);
  expect(ignored("foo\\ ", "foo")).toBe(false);
});

test("an ignored parent directory cannot be re-included by a child negation", () => {
  expect(ignored("foo\n!foo/bar", "foo/bar")).toBe(true);
  expect(ignored("foo/\n!foo/bar", "foo/bar")).toBe(true);
  expect(ignored("foo\n!foo", "foo/bar")).toBe(false);
});

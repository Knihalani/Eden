/**
 * A built-in source over local files (A3): directories and glob patterns become items — one config
 * line in a sources file, no connector to run. Each `list`/`search` rescans paths and re-reads only
 * files whose mtime or size changed; a deleted file reports gone by ref. Once watching is armed the scan
 * itself is reused for `verifyScanMs`: the watchers dirty it on any event, and the short window bounds how
 * long a platform-dropped event can hide a change. The scan stays synchronous — its atomicity on the event
 * loop is what keeps a reader from ever observing a half-applied generation.
 */
import {
  closeSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  watch,
  type FSWatcher,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ContextItem, Scope } from "@eden/protocol";
import { itemId } from "@eden/protocol";
import { dayFactsOf } from "@eden/primitives/day-facts";
import { gitignoreDirectMatch, parseGitignore, type GitignoreRule as CompiledGitignoreRule } from "./gitignore";
import type { ListPage, SearchQuery, Source } from "./source";
import { StaticSource, type StaticDoc } from "./static-source";

export interface FileSourceSpec {
  /** Directory trees and/or glob patterns to index (e.g. "~/notes", "~/docs/**\/*.md"). ~ expands. */
  paths: string[];
  /** Bytes of one file indexed (default 512 KiB); a larger file's text is cut at it. */
  maxBytes?: number;
  /** Most files the source holds (default 10,000): the scan lists newest first past it. */
  maxFiles?: number;
  /** Extra directory basenames recursive scans do not descend into (the generated dependency defaults always apply). */
  excludeDirs?: string[];
  /** Whether recursive scans honor `.gitignore` files (default true). Explicit files and globs are deliberate
   * escapes. */
  respectGitignore?: boolean;
  /** Where relative paths resolve. Source-file loaders pass the configuration file's directory; programmatic specs
   * default to the process cwd. */
  baseDir?: string;
}

const DEFAULT_MAX_BYTES = 512 * 1024;
const DEFAULT_MAX_FILES = 10_000;
/** A NUL in the first 4 KiB calls a file binary: not indexed (a photo, a build artefact). */
const BINARY_SNIFF = 4096;

interface Held {
  mtimeMs: number;
  size: number;
  doc: StaticDoc;
}

const isGlob = (p: string) => /[*?[\]{}]/.test(p);

/** One configured path made absolute: `~` is the daemon user's home; otherwise a relative path resolves in baseDir. */
export function resolveFileSourcePath(path: string, baseDir = process.cwd()): string {
  const t = path.trim();
  if (t === "~") return homedir();
  if (t.startsWith("~/") || t.startsWith("~\\")) return join(homedir(), t.slice(2));
  return resolve(baseDir, t);
}

/** Dependency/build-cache directories a recursive directory scan never descends into. */
const PRUNED_DIRECTORY_NAMES = new Set(["node_modules", "bower_components", "__pycache__", "venv", "site-packages"]);

interface GitignoreRule {
  base: string;
  rules: readonly CompiledGitignoreRule[];
}

function readGitignore(dir: string, base = dir): GitignoreRule | null {
  try {
    return { base, rules: parseGitignore(readFileSync(join(dir, ".gitignore"), "utf8")) };
  } catch {
    return null; // absent or unreadable: an ignore file must not break the scan
  }
}

/** `.gitignore` files between a repository root and the scan root, outermost first. */
function inheritedGitignoreRules(root: string): GitignoreRule[] {
  const chain: string[] = [];
  for (let dir = root; ;) {
    chain.push(dir);
    let inRepository = false;
    try {
      statSync(join(dir, ".git"));
      inRepository = true;
    } catch {}
    if (inRepository) {
      // The scan walker adds the root's own file; these are only its ancestors, outermost first.
      return chain
        .reverse()
        .slice(0, -1)
        .map((dir) => readGitignore(dir))
        .filter((r): r is GitignoreRule => r !== null);
    }
    const parent = dirname(dir);
    if (parent === dir) return [];
    dir = parent;
  }
}

/** Whether `base` strictly contains `path` — the condition for its `.gitignore` to apply to `path` at all. */
function strictAncestor(base: string, path: string): boolean {
  const rel = relative(base, path);
  // Platform separators, not a hard-coded slash: on Windows `relative` answers `..\..` for a path outside the
  // base and a rooted drive path for another drive, both of which a forward-slash test would wave through.
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** The last matching rule across nested ignore files (deepest file wins) for `path` itself, or null. */
function ignoredByGit(path: string, isDirectory: boolean, rules: readonly GitignoreRule[]): boolean | null {
  let verdict: boolean | null = null;
  for (const rule of rules) {
    if (!strictAncestor(rule.base, path)) continue;
    const rel = relative(rule.base, path).replaceAll("\\", "/");
    const matched = gitignoreDirectMatch(rule.rules, rel, isDirectory);
    if (matched !== null) verdict = matched;
  }
  return verdict;
}

/** Full git exclusion semantics for one path under a chain of nested ignore files: a path is excluded when its
 * own last match is positive or when any parent directory is excluded — a negation can re-include a directory
 * itself, but never anything beneath an excluded parent. */
function hierarchicallyIgnored(rules: readonly GitignoreRule[], path: string, isDirectory: boolean): boolean {
  const cache = new Map<string, boolean>();
  const excluded = (p: string, isDir: boolean): boolean => {
    const key = `${isDir ? "d" : "f"}${p}`;
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    let result = false;
    if (rules.some((r) => strictAncestor(r.base, p))) {
      const parent = dirname(p);
      if (parent !== p && excluded(parent, true)) {
        result = true;
      } else {
        result = ignoredByGit(p, isDir, rules) === true;
      }
    }
    cache.set(key, result);
    return result;
  };
  return excluded(path, isDirectory);
}

/**
 * Recursive file scan matching the source's existing contract (`dot:false`, files only, no symlinked
 * entries), with generated dependency directories pruned before traversal. Watching a project or home
 * directory otherwise walks and stats every dependency file on every poll: those files crowd the newest-file
 * cap and dominate scan cost while almost never being the user's own context. `.gitignore` rules are honored
 * in the same traversal so ignored build output and local secrets do not become context merely because their
 * directory is watched. An explicit file path or glob outside this recursive case can still name one of those
 * paths deliberately.
 */
function scanDirectoryTree(
  root: string,
  pruned: ReadonlySet<string>,
  respectGitignore: boolean,
  dirs?: Set<string>,
): string[] {
  const files: string[] = [];
  let realRoot = root;
  try {
    realRoot = realpathSync(root);
  } catch {
    /* the root vanished mid-scan; its entries will vanish too */
  }
  // Entries are built by joining beneath the lexical root and symlinked directories are never descended into,
  // so this lexical offset is exactly the canonical target path when the root itself is a symlink.
  const canonical = (path: string): string => {
    if (realRoot === root) return path;
    const offset = relative(root, path);
    return offset ? join(realRoot, offset) : realRoot;
  };
  const inheritedRules = respectGitignore ? inheritedGitignoreRules(realRoot) : [];
  // Naming an ignored directory itself is the explicit opt-in: ancestor rules still govern an ordinary nested
  // scan root, but they do not make the deliberately chosen root empty before its own tree is read.
  const inherited =
    inheritedRules.length > 0 && !hierarchicallyIgnored(inheritedRules, realRoot, true) ? inheritedRules : [];
  const pending: { dir: string; rules: readonly GitignoreRule[] }[] = [{ dir: root, rules: inherited }];
  while (pending.length > 0) {
    const { dir, rules: inheritedRules } = pending.pop()!;
    dirs?.add(dir);
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue; // a directory can vanish or lose read permission mid-scan, like a glob match can vanish
    }
    const own =
      respectGitignore && entries.some((e) => e.name === ".gitignore") ? readGitignore(dir, canonical(dir)) : null;
    const rules = own ? [...inheritedRules, own] : inheritedRules;
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const path = join(dir, entry.name);
      const isDirectory = entry.isDirectory();
      // The walk never descends into an excluded directory, so every scanned entry's parents are unignored
      // and its own last-match verdict is the whole decision. A negation on a directory itself is honored
      // here, but nothing beneath an excluded directory can be re-included — matching git exactly.
      const verdict = respectGitignore ? ignoredByGit(canonical(path), isDirectory, rules) : null;
      if (verdict === true) continue;
      if (isDirectory) {
        if (!pruned.has(entry.name.toLowerCase())) pending.push({ dir: path, rules });
      } else if (entry.isFile()) {
        files.push(path);
      }
    }
  }
  return files;
}

/**
 * The directory a glob's matching tree hangs from: the pattern's segments before its first wildcard, or null when
 * the pattern starts wildcarded (nothing short of the filesystem root could be watched, and that is not a source's
 * place). Relative segments resolve against the process's working directory, as the scan itself does.
 */
function globBase(pattern: string): string | null {
  const segments = pattern.split(/[\/]/);
  const head: string[] = [];
  for (const seg of segments) {
    if (/[*?[]/.test(seg)) break;
    head.push(seg);
  }
  if (head.length === 0 || head.length === segments.length) return null;
  const base = head.join("/");
  try {
    return statSync(base).isDirectory() ? base : null;
  } catch {
    return null;
  }
}

/** Every file path a path entry names: a file itself, a directory's tree, a glob's matches. */
function matchPaths(
  entry: string,
  pruned: ReadonlySet<string>,
  respectGitignore: boolean,
  dirs?: Set<string>,
): string[] {
  if (isGlob(entry)) {
    try {
      const matches = [...new Bun.Glob(entry).scanSync({ absolute: true, onlyFiles: true, dot: false })];
      if (dirs) {
        for (const f of matches) dirs.add(dirname(f));
        // A glob names no directory, so nothing about its tree is watched for the first match ever landing (the
        // review): the part of the pattern before its first wildcard is a real directory — `notes/**/*.md` has
        // `notes` — and walking it collects what the scan cannot (a glob walk yields files, not the directories
        // it passed through). Watching that tree, a new matching file fires in its own directory, a new subdirectory
        // in its parent, and the rescan either starts picks up both.
        const base = globBase(entry);
        if (base) scanDirectoryTree(base, pruned, respectGitignore, dirs);
      }
      return matches;
    } catch {
      return [];
    }
  }
  try {
    const st = statSync(entry);
    if (st.isFile()) {
      dirs?.add(dirname(entry));
      return [entry];
    }
    if (!st.isDirectory()) return [];
    return scanDirectoryTree(entry, pruned, respectGitignore, dirs);
  } catch {
    return [];
  }
}

/**
 * One text read of a file, or null for binary/unreadable: text is cut at maxBytes. At most maxBytes + 1
 * bytes are read — a giant file in a watched dir must not be loaded whole for the cut or the sniff.
 */
function readText(path: string, maxBytes: number): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const buf = Buffer.alloc(maxBytes + 1);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const read = buf.subarray(0, n);
    if (read.subarray(0, BINARY_SNIFF).includes(0)) return null;
    return read.subarray(0, maxBytes).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * The item's own time when the file IS a mail record — a header block carrying Subject, From and Date lines
 * before the first blank line — exactly as a mail connector reports internalDate (D2229): the record's time is
 * the mail's delivery, not the file's copy. Temporal ordering ("what did I last pay") reads it, and measured on
 * the real corpus the copy's mtime ordered a vendor's invoices behind weeks-older registration mail because every
 * file landed in the export together. Null for any other shape: a note mentioning a date in prose is not its.
 */
export function mailDateOf(text: string): number | null {
  const head = text.slice(0, 8_000);
  const blank = head.search(/\r?\n\r?\n/);
  const block = blank >= 0 ? head.slice(0, blank) : head.slice(0, 2_000);
  if (!/^subject\s*:/im.test(block) || !/^from\s*:/im.test(block)) return null;
  const date = /^date\s*:\s*(.+)$/im.exec(block);
  if (!date) return null;
  const parsed = Date.parse(date[1]!.trim());
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * The mail's own subject for a file that opens as a mail record, null for any other file (D2241): the record's
 * title is what the mail is ABOUT — "Your receipt from Modal Labs" — never the copy's filename, which names
 * nothing. Measured on the real corpus: the spend enumeration's payment shape (D2240) reads the title's
 * vocabulary, and with filename titles no file-imported receipt or invoice ever matched it — the lane seated
 * amount-bearing noise while the month's receipts sat indexed beneath it. The header block is the same one
 * `mailDateOf` reads: a file that is not mail-shaped keeps its filename, exactly as it keeps its mtime.
 */
export function mailSubjectOf(text: string): string | null {
  const head = text.slice(0, 8_000);
  const blank = head.search(/\r?\n\r?\n/);
  const block = blank >= 0 ? head.slice(0, blank) : head.slice(0, 2_000);
  if (!/^subject\s*:/im.test(block) || !/^from\s*:/im.test(block)) return null;
  const subject = /^subject\s*:\s*(.+)$/im.exec(block);
  if (!subject) return null;
  const trimmed = subject[1]!.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * The event's own name for a file that opens as an event record, null for any other file (D2252): the record's
 * title is what the event IS — "15 min meeting between Kaiav Nihalani and suyog bhandari" — never the export's
 * filename, which names nothing. Measured on the real corpus: a person-meeting ask seated the event beneath the
 * mail about it, and the digest — titled `611643e2d920.txt` — gave the agent no sign the item was the meeting it
 * asked for; the answer named the wrong day while the right one sat in context. The shape is the same one
 * `fileMeta` reads for `meta.start`: an `Event:` line at the record's head.
 */
export function eventNameOf(text: string): string | null {
  const head = text.slice(0, 8_000);
  if (!/^event\s*:/im.test(head)) return null;
  const event = /^event\s*:\s*(.+)$/im.exec(head);
  if (!event) return null;
  const trimmed = event[1]!.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** A file's record title: the mail's subject, the event's name, else the copy's filename. */
function recordTitleOf(text: string, fallback: string): string {
  return mailSubjectOf(text) ?? eventNameOf(text) ?? fallback;
}

/**
 * Item meta for a file: directory, extension and size always; `day` (the mtime as an instant) only when
 * the file itself names no day. `meta.day` marks the note as present on its day for the day index and
 * seat days — it is NOT `meta.start`: an event start would pull a plain note into clash checks, the
 * calendar's zone tally and supersession rules, which a touched file must not reach.
 */
function fileMeta(path: string, size: number, mtimeMs: number, text: string): Record<string, string> {
  const meta: Record<string, string> = { dir: dirname(path), ext: extname(path), size: String(size) };
  // A file that opens as an event record — an `Event:` line, then a `When:` line naming an ISO instant — IS
  // the event, not a note touching a day: it takes meta.start (and meta.end) exactly as a calendar connector
  // reports them, so the day index, agenda lookups and the synthesis enumeration (D2219) answer over calendar
  // exports and saved invitations. The plain-note refusal above stands: nothing else here writes meta.start,
  // and a note merely mentioning a time in prose does not match — the shape is the header pair, not the words.
  if (/^event\s*:/im.test(text.slice(0, 8_000))) {
    const when = /^when\s*:\s*(.+)$/im.exec(text.slice(0, 8_000));
    if (when) {
      const [startRaw, endRaw] = when[1]!.split(/\s+to\s+/i);
      const start = Date.parse(startRaw!.trim());
      if (Number.isFinite(start)) {
        meta.start = new Date(start).toISOString();
        const end = endRaw ? Date.parse(endRaw.trim()) : Number.NaN;
        if (Number.isFinite(end)) meta.end = new Date(end).toISOString();
      }
    }
  }
  // `meta.day` is the instant the file belongs to day-wise (its mtime), resolved at the user's offset by the
  // readers that seat it — a day stamped here at the daemon's zone would sit a day off when they differ.
  if (dayFactsOf(basename(path), text) === 0 && meta.start === undefined) meta.day = new Date(mtimeMs).toISOString();
  // Mail landed in a mailbox once: its headers are the delivery evidence the verdict's governing-vs-foreign
  // discrimination reads. Without them a broadcast-shaped truth judges blind — measured live: school-term
  // dates and a gym membership noise-verdicted because the reader could not see they were the user's own.
  // The first blank line ends the head; recipients cap against archival header dumps.
  if (extname(path).toLowerCase() === ".eml") {
    const bounded = text.slice(0, 8_000);
    const separator = bounded.search(/\r?\n\r?\n/);
    const truncated = bounded.length === 8_000 && text.length > bounded.length;
    const completeEnd = bounded.lastIndexOf("\n");
    let complete = bounded;
    if (truncated) {
      if (completeEnd >= 0) complete = bounded.slice(0, completeEnd).replace(/\r$/, "");
      else complete = "";
    }
    const finalLine = truncated && completeEnd >= 0 ? bounded.slice(completeEnd + 1) : bounded;
    let head: string;
    if (separator >= 0) head = bounded.slice(0, separator);
    else if (finalLine.startsWith(" ") || finalLine.startsWith("\t"))
      head = complete.slice(0, complete.lastIndexOf("\n"));
    else head = complete;
    const hops: string[] = [];
    // A cap must never cut through an address: the fragment would read as a different recipient, and the
    // owner inference trusts structured meta over the intact header in the text. Whole recipients join
    // greedily up to the cap — dropping evidence is safe, inventing or mangling it is not.
    const capped = (v: string, cap: number): string => {
      const t = v.trim();
      if (t.length <= cap) return t;
      let out = "";
      for (const part of t.split(",")) {
        // Compact join: the cap is for evidence, not typography — spaces added here would cost whole
        // recipients their place in it.
        const next = out === "" ? part.trim() : `${out},${part.trim()}`;
        if (next.length > cap) break;
        out = next;
      }
      return out;
    };
    let key: string | undefined;
    let value = "";
    const finishHeader = () => {
      if (key !== undefined) {
        const v = capped(value, 300);
        if (v !== "") {
          if (key === "delivered-to") hops.push(v);
          else if (meta[key] === undefined) meta[key] = v;
        }
      }
      key = undefined;
      value = "";
    };
    for (const line of head.split(/\r?\n/)) {
      // RFC folding continues a header on lines that open with whitespace; unfolding keeps long recipient lists
      // legible to the verdict rather than dropping the part of the evidence the sender wrapped.
      if (line.startsWith(" ") || line.startsWith("\t")) {
        if (key !== undefined) value += ` ${line.trim()}`;
        continue;
      }
      finishHeader();
      const m = /^(to|cc|from|delivered-to)\s*:\s*(.*)$/i.exec(line);
      if (!m) continue;
      key = m[1]!.toLowerCase();
      value = m[2]!;
    }
    finishHeader();
    // Servers prepend: the first hop in head order is the final delivery, the strongest owner evidence.
    // Hops join greedily: an overflow drops what does not fit, never what does.
    if (hops.length > 0) {
      let joined = "";
      for (const hop of hops) {
        const next = joined === "" ? hop : `${joined},${hop}`;
        if (next.length > 500) break;
        joined = next;
      }
      if (joined !== "") meta["delivered-to"] = joined;
    }
  }
  return meta;
}

export class FileSource implements Source {
  readonly kind = "file";
  readonly callPriced = false;
  /** A missing file is gone for good, not "could not say". */
  readonly fetchReportsGone = true;
  /** `notifies` once watching is armed (D2187): the filesystem notice is the change channel, and the engine
   * polls the source when it fires rather than on a guess. Before `watchChanges` the source does not notify,
   * so it answers as one that does not — the floor poll is the integrator's then. */
  get notifies(): boolean {
    return this.watching;
  }
  readonly fetchesById = true;
  private readonly maxBytes: number;
  private readonly maxFiles: number;
  private readonly entries: string[];
  private readonly prunedDirs: Set<string>;
  private readonly respectGitignore: boolean;
  private held = new Map<string, Held>();
  /** Every path the last scan matched (in-spec), including ones the cap or a binary sniff left out. */
  private covered = new Set<string>();
  private inner: StaticSource | undefined;

  constructor(
    readonly id: string,
    readonly description: string,
    spec: FileSourceSpec,
  ) {
    this.maxBytes = spec.maxBytes ?? DEFAULT_MAX_BYTES;
    this.maxFiles = spec.maxFiles ?? DEFAULT_MAX_FILES;
    this.respectGitignore = spec.respectGitignore ?? true;
    this.entries = spec.paths.map((p) => resolveFileSourcePath(p, spec.baseDir));
    this.prunedDirs = new Set(PRUNED_DIRECTORY_NAMES);
    for (const d of spec.excludeDirs ?? []) {
      const name = d.trim().toLowerCase();
      if (name) this.prunedDirs.add(name);
    }
  }

  /**
   * Watching (D2187): a file source's change notice is its own — the integrator has no webhook to forward, the
   * filesystem is the channel. Every directory a scan enters, plus the parent of a single-file entry, is watched
   * (a new file in a watched tree fires in its directory; a new directory fires in its parent, and the rescan it
   * starts picks the tree up). Events collapse into one notice per `watchDebounceMs` — a build writing fifty files
   * is one sync, not fifty. Watchers are unref'd: they never keep a process alive, and `close` drops them. A watch
   * that cannot start (the platform's watch cap) only loses immediacy: the source still answers every poll.
   */
  onChange?: () => void;
  private watching = false;
  private watchers: FSWatcher[] = [];
  private noticeTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly watchDebounceMs = 250;

  /** Arms watching. Idempotent; the next scan's `rewatch` puts the watchers on the tree as scanned. */
  watchChanges(onChange: () => void): void {
    this.onChange = onChange;
    if (this.watching) return;
    this.watching = true;
    // Arming itself dirties the scan state: a clean pre-watch scan built no watchers.
    this.scanVersion++;
    // Armed after the first scan (the wiring order is not the integrator's to know): rescan so the watch set is
    // built from the tree as it is — a rewatch of empty sets would watch nothing, silently.
    if (this.inner) this.scan();
  }

  private watchedDirs = new Set<string>();

  private rewatch(dirs: Set<string>, files: Set<string>): void {
    if (!this.watching) return;
    // A file the scan matched is its parent's event; a glob's matches the same. Watching directories, never files:
    // one handle covers everything the directory holds, new files included.
    for (const f of files) dirs.add(dirname(f));
    // The scan runs on every read; the handles are rebuilt only when the tree's shape did, or an edit in flight
    // during the rebuild would be lost — and a busy tree would churn inotify handles on every lookup.
    if (dirs.size === this.watchedDirs.size && [...dirs].every((d) => this.watchedDirs.has(d))) return;
    for (const w of this.watchers) w.close();
    this.watchers = [];
    this.watchedDirs = new Set(dirs);
    for (const dir of dirs) {
      try {
        const w = watch(dir, { persistent: false }, () => this.notice());
        (w as { unref?: () => void }).unref?.();
        this.watchers.push(w);
      } catch {
        /* the platform's cap or a vanished directory: the poll path still answers, only immediacy is lost */
      }
    }
  }

  private notice(): void {
    // Dirty at event time, not when the debounce settles: a read in between must not reuse the pre-edit scan.
    this.scanVersion++;
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => {
      this.noticeTimer = undefined;
      this.onChange?.();
    }, this.watchDebounceMs);
    (this.noticeTimer as { unref?: () => void }).unref?.();
  }

  /**
   * Rescan: re-read files whose mtime or size changed, drop the missing. The cap keeps the maxFiles
   * *newest* matches — cutting the scan order would keep whichever files sort first and never drop
   * held entries past it. Rebuilds the term index.
   */
  private scanVersion = 0;
  private scannedVersion = -1;
  private scannedAt = 0;
  /** Watched scans are verified even if the platform drops an event: past this age the next read rescans. */
  private readonly verifyScanMs = 5_000;

  private scan(): void {
    // Unwatched there is no change channel, so every read rescans as it always has. Watched, a scan no event
    // has dirtied is reused inside the verification window instead of walking the same tree on every lookup.
    if (this.watching && this.scannedVersion === this.scanVersion && Date.now() - this.scannedAt < this.verifyScanMs)
      return;
    const version = ++this.scanVersion;
    const matched = new Set<string>();
    const dirs = new Set<string>();
    for (const e of this.entries)
      for (const p of matchPaths(e, this.prunedDirs, this.respectGitignore, this.watching ? dirs : undefined))
        matched.add(p);
    if (this.watching) this.rewatch(dirs, matched);
    const statred: { path: string; mtimeMs: number; size: number }[] = [];
    for (const path of matched) {
      try {
        const st = statSync(path);
        statred.push({ path, mtimeMs: st.mtimeMs, size: st.size });
      } catch {
        /* vanished between glob and stat */
      }
    }
    statred.sort((a, b) => b.mtimeMs - a.mtimeMs);
    this.covered = new Set(statred.map((s) => s.path));
    const keep = new Set(statred.slice(0, this.maxFiles).map((s) => s.path));
    let dirty = false;
    for (const { path, mtimeMs, size } of statred.slice(0, this.maxFiles)) {
      const old = this.held.get(path);
      if (old && old.mtimeMs === mtimeMs && old.size === size) continue;
      const text = readText(path, this.maxBytes);
      if (text === null) {
        if (old) this.held.delete(path);
        dirty ||= old !== undefined;
        continue;
      }
      dirty = true;
      const mailAt = mailDateOf(text);
      this.held.set(path, {
        mtimeMs,
        size,
        doc: {
          ref: path,
          title: recordTitleOf(text, basename(path)),
          text,
          url: `file://${path}`,
          updatedAt: mailAt ?? mtimeMs,
          meta: fileMeta(path, size, mtimeMs, text),
        },
      });
    }
    for (const p of [...this.held.keys()]) {
      if (!keep.has(p)) {
        this.held.delete(p);
        dirty = true;
      }
    }
    if (dirty || !this.inner) {
      const docs = [...this.held.values()]
        .sort((a, b) => (b.doc.updatedAt ?? 0) - (a.doc.updatedAt ?? 0))
        .map((h) => h.doc);
      this.inner = new StaticSource(this.id, this.description, docs);
    }
    this.scannedVersion = version;
    this.scannedAt = Date.now();
  }

  get listsByTime(): boolean {
    return true; // every item carries mtime, so a dated request can list what falls in its window
  }

  async search(query: SearchQuery, _signal: AbortSignal): Promise<ContextItem[]> {
    this.scan();
    const items = await this.inner!.search(query);
    // Undated files list on their modified day through fileMeta's meta.day; this merge adds the
    // mtime day for files that name days of their own too — a note written Monday about Friday also
    // answers "what did I touch Monday", never masking the days its text names (a meta.start would).
    const w = query.window;
    if (!w || items.length >= query.limit) return items;
    const have = new Set(items.map((i) => i.ref));
    // The window's days are at the user's offset (`offsetMinutes`), so the mtime day is read there too.
    const offset = (w.offsetMinutes ?? 0) * 60_000;
    for (const { doc, mtimeMs } of [...this.held.values()].sort((a, b) => b.mtimeMs - a.mtimeMs)) {
      if (items.length >= query.limit) break;
      if (have.has(doc.ref)) continue;
      const day = new Date(mtimeMs + offset).toISOString().slice(0, 10);
      if (day >= w.start && day < w.end) {
        items.push({ ...doc, id: itemId(this.id, doc.ref), sourceId: this.id });
      }
    }
    return items;
  }

  async list(_scope: Scope, cursor: string | undefined, limit: number, _signal: AbortSignal): Promise<ListPage> {
    this.scan();
    const docs = [...this.held.values()]
      .sort((a, b) => (b.doc.updatedAt ?? 0) - (a.doc.updatedAt ?? 0))
      .map((h) => h.doc);
    const from = cursor ? Number(cursor) : 0;
    const items = docs.slice(from, from + limit).map((d) => ({ ...d, id: itemId(this.id, d.ref), sourceId: this.id }));
    return { items, next: from + limit < docs.length ? String(from + limit) : null };
  }

  async fetch(ref: string, _scope: Scope, _signal: AbortSignal): Promise<ContextItem | null> {
    // Only refs the configured paths cover are ever opened: a pushed ref naming an arbitrary local
    // path (`/etc/passwd`) must not be read into an item (SEC: fetch is not a file API).
    this.scan();
    const held = this.held.get(ref);
    if (held) return { id: itemId(this.id, ref), sourceId: this.id, ...held.doc };
    // In-spec but not indexed — the cap kept newer files, or it turned binary then back to text: read
    // it on demand rather than report a matching file gone (that answer drops the cached item).
    if (!this.covered.has(ref)) return null;
    const st = statSync(ref);
    const text = readText(ref, this.maxBytes);
    if (text === null) return null;
    return {
      id: itemId(this.id, ref),
      sourceId: this.id,
      ref,
      title: recordTitleOf(text, basename(ref)),
      text,
      url: `file://${ref}`,
      updatedAt: mailDateOf(text) ?? st.mtimeMs,
      meta: fileMeta(ref, st.size, st.mtimeMs, text),
    };
  }

  async close(): Promise<void> {
    this.watching = false;
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.noticeTimer = undefined;
    for (const w of this.watchers) w.close();
    this.watchers = [];
  }
}

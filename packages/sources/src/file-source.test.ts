import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileSource } from "./file-source";

const scope = { tenantId: "local", userId: "u" };
const signal = new AbortController().signal;

function withDir(fn: (dir: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "eden-filesrc-"));
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

test("a directory's files are listed, searched and fetched; mtime rescan picks up edits", () =>
  withDir(async (dir) => {
    writeFileSync(join(dir, "renewal.md"), "Dana Lee wants 12% off the Globex renewal");
    writeFileSync(join(dir, "plumber.txt"), "The plumber repairs the kitchen sink for 85 pounds.");
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "sub", "note.md"), "sub note about the attic");
    const s = new FileSource("docs", "local docs", { paths: [dir] });

    const page = await s.list(scope, undefined, 10, signal);
    expect(page.items.map((i) => i.title).sort()).toEqual(["note.md", "plumber.txt", "renewal.md"]);
    expect(page.next).toBeNull();
    expect(page.items[0]!.url).toMatch(/^file:\/\//);

    const hits = await s.search({ scope, text: "kitchen sink", entities: [], limit: 10 }, signal);
    expect(hits.map((h) => h.ref)).toEqual([join(dir, "plumber.txt")]);

    const one = await s.fetch(join(dir, "renewal.md"), scope, signal);
    expect(one?.text).toContain("12%");

    // mtime rescan: an edit with a new mtime is re-read; a deleted file reports gone.
    writeFileSync(join(dir, "renewal.md"), "Dana Lee now wants 15% off");
    utimesSync(join(dir, "renewal.md"), new Date(Date.now() + 5000), new Date(Date.now() + 5000));
    const hits2 = await s.search({ scope, text: "15%", entities: [], limit: 10 }, signal);
    expect(hits2.map((h) => h.text)).toEqual(["Dana Lee now wants 15% off"]);

    rmSync(join(dir, "plumber.txt"));
    const page2 = await s.list(scope, undefined, 10, signal);
    expect(page2.items.map((i) => i.title).sort()).toEqual(["note.md", "renewal.md"]);
    expect(await s.fetch(join(dir, "plumber.txt"), scope, signal)).toBeNull();
  }));

test("a watched clean scan is reused in its verification window; a filesystem notice dirties it", () =>
  withDir(async (dir) => {
    writeFileSync(join(dir, "note.md"), "alpha");
    const s = new FileSource("docs", "local docs", { paths: [dir] });
    s.watchChanges(() => {});
    // rewatch runs once per scan body while watching, so counting it counts the tree walks themselves.
    const priv = s as unknown as { rewatch: (dirs: Set<string>, files: Set<string>) => void; notice: () => void };
    const inner = priv.rewatch;
    let scans = 0;
    priv.rewatch = (dirs, files) => {
      scans++;
      inner.call(s, dirs, files);
    };
    await s.list(scope, undefined, 10, signal);
    expect(scans).toBe(1);
    // Nothing fired: the clean watched scan answers the next reads instead of walking the same tree again.
    await s.list(scope, undefined, 10, signal);
    await s.search({ scope, text: "alpha", entities: [], limit: 10 }, signal);
    expect(scans).toBe(1);
    // A filesystem notice dirties the generation: the next read walks again even inside the window.
    priv.notice();
    await s.list(scope, undefined, 10, signal);
    expect(scans).toBe(2);
    await s.close();
  }));

test("recursive scans prune generated dependency directories but explicit files can still be watched", () =>
  withDir(async (dir) => {
    mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
    mkdirSync(join(dir, "sub", "__pycache__"), { recursive: true });
    writeFileSync(join(dir, "note.md"), "the important note");
    writeFileSync(join(dir, "node_modules", "pkg", "junk.md"), "newest dependency noise");
    writeFileSync(join(dir, "sub", "__pycache__", "junk.md"), "cache noise");
    const future = new Date(Date.now() + 60_000);
    utimesSync(join(dir, "node_modules", "pkg", "junk.md"), future, future);
    utimesSync(join(dir, "sub", "__pycache__", "junk.md"), future, future);

    const s = new FileSource("docs", "local docs", { paths: [dir], maxFiles: 1 });
    const page = await s.list(scope, undefined, 10, signal);
    expect(page.items.map((i) => i.title)).toEqual(["note.md"]);

    const explicit = new FileSource("docs", "local docs", {
      paths: [join(dir, "node_modules", "pkg", "junk.md")],
    });
    expect((await explicit.list(scope, undefined, 10, signal)).items.map((i) => i.title)).toEqual(["junk.md"]);
  }));

test("excludeDirs adds caller-chosen recursive directory pruning", () =>
  withDir(async (dir) => {
    mkdirSync(join(dir, "build"), { recursive: true });
    writeFileSync(join(dir, "build", "generated.md"), "generated noise");
    writeFileSync(join(dir, "note.md"), "the important note");
    const s = new FileSource("docs", "local docs", { paths: [dir], excludeDirs: [" build "] });
    expect((await s.list(scope, undefined, 10, signal)).items.map((i) => i.title)).toEqual(["note.md"]);
  }));

test("recursive scans honor repository and nested .gitignore rules", () =>
  withDir(async (dir) => {
    mkdirSync(join(dir, ".git"));
    mkdirSync(join(dir, "docs", "build"), { recursive: true });
    mkdirSync(join(dir, "docs", "inner"), { recursive: true });
    writeFileSync(join(dir, ".gitignore"), "build/\nsecret.txt\n*.log\n");
    writeFileSync(join(dir, "docs", "note.md"), "the important note");
    writeFileSync(join(dir, "docs", "secret.txt"), "local secret");
    writeFileSync(join(dir, "docs", "debug.log"), "ignored log");
    writeFileSync(join(dir, "docs", "build", "generated.md"), "generated noise");
    writeFileSync(join(dir, "docs", "inner", ".gitignore"), "!keep.log\n");
    writeFileSync(join(dir, "docs", "inner", "keep.log"), "explicitly re-included");
    writeFileSync(join(dir, "docs", "inner", "drop.log"), "still ignored");

    const scanRoot = join(dir, "docs");
    const s = new FileSource("docs", "local docs", { paths: [scanRoot] });
    expect((await s.list(scope, undefined, 10, signal)).items.map((i) => i.title).sort()).toEqual([
      "keep.log",
      "note.md",
    ]);

    const explicit = new FileSource("docs", "local docs", { paths: [join(scanRoot, "secret.txt")] });
    expect((await explicit.list(scope, undefined, 10, signal)).items.map((i) => i.title)).toEqual(["secret.txt"]);

    const all = new FileSource("docs", "local docs", { paths: [scanRoot], respectGitignore: false });
    expect((await all.list(scope, undefined, 10, signal)).items.map((i) => i.title).sort()).toEqual([
      "debug.log",
      "drop.log",
      "generated.md",
      "keep.log",
      "note.md",
      "secret.txt",
    ]);
  }));

test("naming an ignored directory itself overrides ancestor ignore rules", () =>
  withDir(async (dir) => {
    mkdirSync(join(dir, ".git"));
    mkdirSync(join(dir, "archive", "meeting-notes"), { recursive: true });
    writeFileSync(join(dir, ".gitignore"), "archive/**/*\n");
    writeFileSync(join(dir, "archive", "meeting-notes", "note.md"), "deliberately watched needle");

    const s = new FileSource("docs", "local docs", { paths: [join(dir, "archive", "meeting-notes")] });
    expect((await s.list(scope, undefined, 10, signal)).items.map((i) => i.title)).toEqual(["note.md"]);
  }));

test("a symlinked scan root inherits repository rules from its target", () =>
  withDir(async (dir) => {
    mkdirSync(join(dir, "repo", ".git"), { recursive: true });
    mkdirSync(join(dir, "repo", "target"), { recursive: true });
    writeFileSync(join(dir, "repo", ".gitignore"), "target/generated.txt\n");
    writeFileSync(join(dir, "repo", "target", "generated.txt"), "generated noise");
    writeFileSync(join(dir, "repo", "target", "note.md"), "linked needle");
    symlinkSync(join(dir, "repo", "target"), join(dir, "linked"), "dir");

    const s = new FileSource("docs", "local docs", { paths: [join(dir, "linked")] });
    expect((await s.list(scope, undefined, 10, signal)).items.map((i) => i.title)).toEqual(["note.md"]);
  }));

test("trailing globstar ignores contents without blocking nested negations", () =>
  withDir(async (dir) => {
    mkdirSync(join(dir, "docs", "nested"), { recursive: true });
    writeFileSync(join(dir, "docs", "keep.md"), "re-included needle");
    writeFileSync(join(dir, "docs", "drop.md"), "ignored needle");
    writeFileSync(join(dir, "docs", "nested", "deep.md"), "deep needle");
    writeFileSync(join(dir, ".gitignore"), "docs/**\n!docs/keep.md\n");
    const s = new FileSource("docs", "local docs", { paths: [dir] });
    expect((await s.list(scope, undefined, 10, signal)).items.map((i) => i.title)).toEqual(["keep.md"]);

    writeFileSync(join(dir, ".gitignore"), "docs/**/\n");
    const dirsOnly = new FileSource("docs", "local docs", { paths: [dir] });
    expect((await dirsOnly.list(scope, undefined, 10, signal)).items.map((i) => i.title).sort()).toEqual([
      "drop.md",
      "keep.md",
    ]);
  }));

test("a negation cannot re-include files beneath an excluded directory", () =>
  withDir(async (dir) => {
    mkdirSync(join(dir, "docs", "nested"), { recursive: true });
    writeFileSync(join(dir, "docs", "nested", "keep.md"), "unreachable needle");
    writeFileSync(join(dir, "docs", "nested", "deep.md"), "deep needle");
    writeFileSync(join(dir, ".gitignore"), "docs/**\n!docs/nested/keep.md\n");
    const s = new FileSource("docs", "local docs", { paths: [dir] });
    expect((await s.list(scope, undefined, 10, signal)).items).toEqual([]);

    // Re-including the directory itself first makes the file negation effective, exactly as in git.
    writeFileSync(join(dir, ".gitignore"), "docs/**\n!docs/nested/\n!docs/nested/keep.md\n");
    const reIncluded = new FileSource("docs", "local docs", { paths: [dir] });
    expect((await reIncluded.list(scope, undefined, 10, signal)).items.map((i) => i.title)).toEqual(["keep.md"]);
  }));

test("a nested negation re-including the scan root keeps inherited rules in force", () =>
  withDir(async (dir) => {
    mkdirSync(join(dir, ".git"));
    mkdirSync(join(dir, "a", "b"), { recursive: true });
    writeFileSync(join(dir, ".gitignore"), "b/\n*.log\n");
    writeFileSync(join(dir, "a", ".gitignore"), "!b/\n");
    writeFileSync(join(dir, "a", "b", "note.md"), "visible needle");
    writeFileSync(join(dir, "a", "b", "debug.log"), "still excluded noise");

    const s = new FileSource("docs", "local docs", { paths: [join(dir, "a", "b")] });
    expect((await s.list(scope, undefined, 10, signal)).items.map((i) => i.title)).toEqual(["note.md"]);
  }));

test("glob patterns, maxFiles bound and binary skipping", () =>
  withDir(async (dir) => {
    writeFileSync(join(dir, "a.md"), "alpha");
    writeFileSync(join(dir, "b.txt"), "beta");
    writeFileSync(join(dir, "bin.dat"), Buffer.from([0, 1, 2, 3]));
    const s = new FileSource("docs", "local docs", { paths: [join(dir, "*.md")], maxFiles: 1 });
    const page = await s.list(scope, undefined, 10, signal);
    expect(page.items.map((i) => i.title)).toEqual(["a.md"]);
    const s2 = new FileSource("docs", "local docs", { paths: [dir] });
    const page2 = await s2.list(scope, undefined, 10, signal);
    expect(page2.items.some((i) => i.title === "bin.dat")).toBe(false);
  }));

test("list pages by offset cursor", () =>
  withDir(async (dir) => {
    for (const n of ["f1.md", "f2.md", "f3.md"]) writeFileSync(join(dir, n), n);
    const s = new FileSource("docs", "d", { paths: [dir] });
    const p1 = await s.list(scope, undefined, 2, signal);
    expect(p1.items.length).toBe(2);
    expect(p1.next).toBe("2");
    const p2 = await s.list(scope, p1.next!, 2, signal);
    expect(p2.items.length).toBe(1);
    expect(p2.next).toBeNull();
  }));

test("a note with no dates of its own is placed on its modified day; a dated note keeps its days", () =>
  withDir(async (dir) => {
    const monday = new Date("2026-11-16T10:00:00Z");
    writeFileSync(join(dir, "plain.md"), "met Sam for coffee");
    writeFileSync(join(dir, "dated.md"), "the offsite is on 4 December");
    utimesSync(join(dir, "plain.md"), monday, monday);
    const s = new FileSource("docs", "d", { paths: [dir] });

    const items = (await s.list(scope, undefined, 10, signal)).items;
    // meta.day is the mtime as an instant: the engine resolves it to the user's day at their offset.
    expect(items.find((i) => i.title === "plain.md")?.meta?.day).toBe(monday.toISOString());
    const want = monday.toISOString().slice(0, 10);
    expect(items.find((i) => i.title === "plain.md")?.meta?.start).toBeUndefined();
    expect(items.find((i) => i.title === "dated.md")?.meta?.day).toBeUndefined();

    // The stamped day answers a dated lookup on the file's own day (the engine reads meta.day).
    const next = new Date(monday.getTime() + 86_400_000);
    const end = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, "0")}-${String(next.getDate()).padStart(2, "0")}`;
    const hits = await s.search({ scope, text: "", entities: [], limit: 10, window: { start: want, end } }, signal);
    expect(hits.map((h) => h.title)).toEqual(["plain.md"]);
  }));

test("watchChanges: an edit fires one debounced notice, and close disarms it (D2187)", () =>
  withDir(async (dir) => {
    writeFileSync(join(dir, "a.md"), "alpha");
    const s = new FileSource("docs", "local docs", { paths: [dir] });
    // The watch set is built from a scan, so the first listing precedes it.
    await s.list(scope, undefined, 10, signal);
    let notices = 0;
    s.watchChanges(() => notices++);
    // Rebuild the watchers now that watching is armed (the scan predated it).
    await s.list(scope, undefined, 10, signal);
    expect(s.notifies).toBe(true);
    writeFileSync(join(dir, "a.md"), "alpha edited");
    writeFileSync(join(dir, "b.md"), "beta new file");
    const deadline = Date.now() + 3000;
    while (notices === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    expect(notices).toBeGreaterThan(0);
    // Debounce: a burst of writes settles into few notices, never one per write.
    const before = notices;
    for (let i = 0; i < 6; i++) writeFileSync(join(dir, `burst-${i}.md`), `x${i}`);
    await new Promise((r) => setTimeout(r, 900));
    expect(notices - before).toBeLessThan(4);
    await s.close();
    expect(s.notifies).toBe(false);
    const settled = notices;
    writeFileSync(join(dir, "after-close.md"), "y");
    await new Promise((r) => setTimeout(r, 700));
    expect(notices).toBe(settled);
  }));

test("watchChanges: a glob's first-ever match fires in its static base tree (D2187)", () =>
  withDir(async (dir) => {
    mkdirSync(join(dir, "notes"));
    writeFileSync(join(dir, "notes", "other.txt"), "not a match");
    const s = new FileSource("docs", "local docs", { paths: [join(dir, "notes", "**", "*.md")] });
    await s.list(scope, undefined, 10, signal);
    let notices = 0;
    s.watchChanges(() => notices++);
    await s.list(scope, undefined, 10, signal);
    // No match exists yet: only the static base's tree can be watched, and the first match lands in it.
    writeFileSync(join(dir, "notes", "first.md"), "the first match");
    const deadline = Date.now() + 3000;
    while (notices === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    expect(notices).toBeGreaterThan(0);
    await s.close();
  }));

test("an .eml file carries its delivery headers in meta; a plain file carries none", () =>
  withDir(async (dir) => {
    writeFileSync(
      join(dir, "policy.eml"),
      "Subject: Updated travel policy\nFrom: Priya Raman <priya@company.example>\nTo: all-staff@company.example\nDelivered-To: user@example.com\n\nForwarding the policy.",
    );
    writeFileSync(join(dir, "notes.md"), "To: nobody in particular\n\nnot mail at all");
    const s = new FileSource("docs", "local docs", { paths: [dir] });
    const page = await s.list(scope, undefined, 10, signal);
    // A mail-shaped file's title is the mail's own subject (D2241): the record is about what the mail is about,
    // never the copy's filename.
    const eml = page.items.find((i) => i.title === "Updated travel policy");
    // The verdict's governing-vs-foreign discrimination reads exactly these: who it came from, who it
    // reached, and the final delivery hop — a broadcast-shaped truth must not judge blind.
    expect(eml?.meta?.from).toBe("Priya Raman <priya@company.example>");
    expect(eml?.meta?.to).toBe("all-staff@company.example");
    expect(eml?.meta?.["delivered-to"]).toBe("user@example.com");
    const md = page.items.find((i) => i.title === "notes.md");
    expect(md?.meta?.to).toBeUndefined();
  }));

test("an event-shaped file carries meta.start and meta.end; a plain note mentioning a time does not", () =>
  withDir(async (dir) => {
    writeFileSync(
      join(dir, "sync.txt"),
      "Event: 1:1 with Dana Lee\n\nLocation: meet.example/abc\n\nWhen: 2026-10-28T14:00:00Z to 2026-10-28T14:30:00Z\n",
    );
    writeFileSync(join(dir, "note.md"), "When: 2026-10-28T14:00:00Z is when I meant\njust a note");
    const s = new FileSource("docs", "local docs", { paths: [dir] });
    const page = await s.list(scope, undefined, 10, signal);
    // An event-shaped file's title is the event's own name (D2252): the record is what the event is, never
    // the export's filename — exactly as a mail record's is its subject (D2241).
    const ev = page.items.find((i) => i.title === "1:1 with Dana Lee");
    // The header pair is the shape of an event record: the day index, agenda lookups and the synthesis
    // enumeration (D2219) read exactly what a calendar connector would have written.
    expect(ev?.meta?.start).toBe("2026-10-28T14:00:00.000Z");
    expect(ev?.meta?.end).toBe("2026-10-28T14:30:00.000Z");
    expect(ev?.meta?.day).toBeUndefined();
    const note = page.items.find((i) => i.title === "note.md");
    expect(note?.meta?.start).toBeUndefined();
  }));

test("an uppercase .EML unfolds folded recipients and keeps every delivery hop in head order", () =>
  withDir(async (dir) => {
    writeFileSync(
      join(dir, "folded.EML"),
      "Subject: Updated travel policy\r\nTo: all-staff@company.example,\r\n\tPriya Raman <priya@company.example>\r\nDelivered-To: user@example.com\r\nDelivered-To: forwarder@example.com\r\n\r\nForwarding the policy.",
    );
    const s = new FileSource("docs", "local docs", { paths: [dir] });
    const page = await s.list(scope, undefined, 10, signal);
    const eml = page.items.find((i) => i.title === "folded.EML");
    expect(eml?.meta?.to).toBe("all-staff@company.example, Priya Raman <priya@company.example>");
    expect(eml?.meta?.["delivered-to"]).toBe("user@example.com,forwarder@example.com");
  }));

test("an .eml header cap drops an incomplete folded address", () =>
  withDir(async (dir) => {
    const prefix = "X-Archive: ${";
    const filler = "x".repeat(7_970 - prefix.length);
    writeFileSync(
      join(dir, "truncated.eml"),
      `${prefix}${filler}\nTo: user@example.com,\n\tpartial@example.com\n\nBody`,
    );
    const s = new FileSource("docs", "local docs", { paths: [dir] });
    const page = await s.list(scope, undefined, 10, signal);
    const eml = page.items.find((i) => i.title === "truncated.eml");
    expect(eml?.meta?.to).toBeUndefined();
  }));

test("an .eml cap keeps a complete CRLF header before a cut line", () =>
  withDir(async (dir) => {
    const prefix = "X-Archive: ${";
    const filler = "x".repeat(7_970 - prefix.length);
    writeFileSync(
      join(dir, "crlf-truncated.eml"),
      `${prefix}${filler}\r\nTo: user@example.com\r\nX-Cut: partial\r\n\r\nBody`,
    );
    const s = new FileSource("docs", "local docs", { paths: [dir] });
    const page = await s.list(scope, undefined, 10, signal);
    const eml = page.items.find((i) => i.title === "crlf-truncated.eml");
    expect(eml?.meta?.to).toBe("user@example.com");
  }));

test("a mail-shaped file's updatedAt is the mail's delivery, not the file's copy (D2229)", () =>
  withDir(async (dir) => {
    const mail = join(dir, "invoice.txt");
    writeFileSync(
      mail,
      "Subject: Your invoice is attached\nFrom: Cloudflare <noreply@notify.cloudflare.com>\nDate: Fri, 04 Dec 2026 14:31:41 +0000\n\nYour invoice is ready",
    );
    writeFileSync(join(dir, "note.txt"), "Date ideas for the weekend and other prose");
    const s = new FileSource("docs", "local docs", { paths: [dir] });
    const page = await s.list(scope, undefined, 10, signal);
    const item = page.items.find((i) => i.title === "Your invoice is attached");
    expect(item?.updatedAt).toBe(Date.parse("Fri, 04 Dec 2026 14:31:41 +0000"));
    const note = page.items.find((i) => i.title === "note.txt");
    expect(note?.updatedAt).not.toBe(item?.updatedAt);
    const fetched = await s.fetch(mail, scope, signal);
    expect(fetched?.updatedAt).toBe(Date.parse("Fri, 04 Dec 2026 14:31:41 +0000"));
  }));

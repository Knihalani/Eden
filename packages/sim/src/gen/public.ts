/**
 * Non-mail public corpora for the generalisation benchmark (plans/generalisation.md): a Stack Exchange site as a forum
 * and a GitHub repository's issues as a tracker. Each item keeps the platform's own API row in `meta.row` — the JSON an
 * MCP server for that platform would return — so the `mcp` arm serves Eden exactly what it would meet in the wild.
 * The item's own title, text and time are the corpus's truth for the question writer and the scorer, never the engine.
 *
 * Stack Exchange data: CC BY-SA, archive.org's `stackexchange` dumps. GitHub issues: the public `lewtun/github-issues`
 * dataset (huggingface/datasets' issues in GitHub's REST shape).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ContextItem } from "@eden/protocol";
import { itemId } from "@eden/protocol";
import type { Corpus, CorpusSource } from "./corpus";

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", "#xA": "\n", "#xD": "\r" };
const unescape = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) => {
    if (ENTITIES[e] !== undefined) return ENTITIES[e]!;
    if (e[0] === "#")
      return String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
    return m;
  });

/** The `<row .../>` elements of a Stack Exchange dump file, as attribute maps. */
export function* xmlRows(file: string): Generator<Record<string, string>> {
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trimStart().startsWith("<row ")) continue;
    const row: Record<string, string> = {};
    for (const m of line.matchAll(/(\w+)="([^"]*)"/g)) row[m[1]!] = unescape(m[2]!);
    yield row;
  }
}

/** Plain text of an HTML body, for the corpus's own text (the question writer and the scorer read this). */
export const plain = (html: string) =>
  unescape(html.replace(/<br\s*\/?>|<\/p>|<\/li>|<\/h\d>/gi, "\n").replace(/<[^>]+>/g, ""))
    .replace(/\n{3,}/g, "\n\n")
    .trim();

interface Built {
  items: ContextItem[];
  /** Posts per author, for choosing the corpus's user. */
  authors: Map<string, number>;
}

/** The corpus over one source's built items, newest first; the user is the most prolific author. */
function finish(origin: string, source: Omit<CorpusSource, "items">, built: Built): Corpus {
  const items = built.items.sort((a, b) => b.updatedAt! - a.updatedAt!);
  const [name] = [...built.authors.entries()].sort((a, b) => b[1] - a[1])[0] ?? [""];
  return {
    id: origin,
    origin,
    user: { name, addresses: [] },
    now: items[0]!.updatedAt! + 3_600_000,
    sources: [{ id: source.id, kind: source.kind, description: source.description, items }],
  };
}

/** One more post by an author, for choosing the corpus's user; a post without one is not counted. */
function countAuthor(built: Built, author: string): void {
  if (author) built.authors.set(author, (built.authors.get(author) ?? 0) + 1);
}

const FORUM = "forum";

/**
 * A Stack Exchange site as one member's forum: the newest `max` posts (questions and answers), each as the API's
 * question or answer object (`owner.display_name`, `creation_date` in epoch seconds, HTML `body`, `link`). The user
 * is the most active poster among them.
 */
export function stackExchangeCorpus(dir: string, site: string, max = 6000): Corpus {
  const users = new Map<string, string>();
  for (const u of xmlRows(join(dir, "Users.xml"))) users.set(u.Id!, u.DisplayName ?? "");
  const posts = [...xmlRows(join(dir, "Posts.xml"))].filter((p) => p.PostTypeId === "1" || p.PostTypeId === "2");
  const titles = new Map(posts.filter((p) => p.PostTypeId === "1").map((p) => [p.Id!, p.Title ?? ""]));
  posts.sort((a, b) => Date.parse(`${b.CreationDate}Z`) - Date.parse(`${a.CreationDate}Z`));
  const built: Built = { items: [], authors: new Map() };
  for (const p of posts.slice(0, max)) {
    const title = postTitle(p, titles);
    if (!title) continue;
    const author = users.get(p.OwnerUserId ?? "") ?? p.OwnerDisplayName ?? "";
    countAuthor(built, author);
    built.items.push(postItem(p, title, author, site));
  }
  return finish(
    `stackexchange:${site}`,
    { id: FORUM, kind: "forum", description: `Posts on ${site}, a Q&A forum the user takes part in.` },
    built,
  );
}

/** A post's thread title: a question's own, an answer's question's ("" when that question is not in the dump). */
function postTitle(p: Record<string, string>, titles: Map<string, string>): string {
  return p.PostTypeId === "1" ? (p.Title ?? "") : (titles.get(p.ParentId ?? "") ?? "");
}

/** One post as the forum source's item, carrying the API's object for it in `meta.row`. */
function postItem(p: Record<string, string>, title: string, author: string, site: string): ContextItem {
  const question = p.PostTypeId === "1";
  const time = Date.parse(`${p.CreationDate}Z`);
  const link = `https://${site}/${question ? "q" : "a"}/${p.Id}`;
  const row = postRow(p, title, author, link);
  return {
    id: itemId(FORUM, p.Id!),
    sourceId: FORUM,
    ref: p.Id!,
    title: question ? title : `Answer: ${title}`,
    text: `${plain(p.Body ?? "")}\n\nPosted by ${author || "a deleted user"} on ${p.CreationDate}`,
    url: link,
    updatedAt: time,
    meta: { row: JSON.stringify(row), author },
  };
}

/** A post as the Stack Exchange API's question or answer object. */
function postRow(p: Record<string, string>, title: string, author: string, link: string): Record<string, unknown> {
  const question = p.PostTypeId === "1";
  return {
    ...(question ? { question_id: Number(p.Id) } : { answer_id: Number(p.Id), question_id: Number(p.ParentId) }),
    title,
    body: p.Body ?? "",
    owner: author ? { display_name: author, user_id: Number(p.OwnerUserId ?? 0) } : { user_type: "does_not_exist" },
    creation_date: Math.floor(Date.parse(`${p.CreationDate}Z`) / 1000),
    score: Number(p.Score ?? 0),
    ...(question
      ? { tags: (p.Tags ?? "").split(/[|<>]/).filter(Boolean), answer_count: Number(p.AnswerCount ?? 0) }
      : { is_accepted: false }),
    link,
  };
}

const GITHUB = "github";

/**
 * A GitHub repository's issues and pull requests as one contributor's tracker, each as the REST API's issue object
 * (`user.login`, `assignees`, `labels`, `state`, ISO `created_at`/`updated_at`/`closed_at`, `html_url`). The user is
 * the most active author.
 */
export function githubIssuesCorpus(file: string, repo: string, max = 4000): Corpus {
  const built: Built = { items: [], authors: new Map() };
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
  const seen = new Set<number>();
  for (const line of lines) {
    if (seen.size >= max) break;
    const r = JSON.parse(line) as Record<string, any>;
    // The dataset repeats some issues (116 distinct in its first 200 lines): one row an issue, as the API returns.
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    const login: string = r.user?.login ?? "";
    countAuthor(built, login);
    built.items.push(issueItem(r, login));
  }
  return finish(
    `github:${repo}`,
    { id: GITHUB, kind: "issues", description: `Issues and pull requests of the ${repo} repository.` },
    built,
  );
}

/** An epoch-milliseconds time as an ISO string, null kept. */
const iso = (v: unknown) => (v === null || v === undefined ? null : new Date(Number(v)).toISOString());

/** One dataset row as the issues source's item, carrying the API's issue object in `meta.row`. */
function issueItem(r: Record<string, any>, login: string): ContextItem {
  // The dataset holds epoch milliseconds; GitHub's API returns ISO strings, so the row carries those.
  r.created_at = iso(r.created_at);
  r.updated_at = iso(r.updated_at);
  r.closed_at = iso(r.closed_at);
  const time = Date.parse(r.updated_at ?? r.created_at);
  const row = issueRow(r, login);
  return {
    id: itemId(GITHUB, String(r.id)),
    sourceId: GITHUB,
    ref: String(r.id),
    title: r.title,
    text: `${(r.body ?? "").slice(0, 6000)}\n\n${issueFacts(r, row, login).join(" ")}`,
    url: r.html_url,
    updatedAt: time,
    meta: { row: JSON.stringify(row), author: login },
  };
}

/** A dataset row (its times already ISO) as GitHub's REST issue object. */
function issueRow(r: Record<string, any>, login: string) {
  return {
    id: r.id,
    number: r.number,
    title: r.title,
    body: r.body ?? "",
    state: r.state,
    user: { login, id: r.user?.id, type: r.user?.type },
    assignees: (r.assignees ?? []).map((a: any) => ({ login: a.login, id: a.id })),
    labels: (r.labels ?? []).map((l: any) => ({ name: l.name })),
    comments: Array.isArray(r.comments) ? r.comments.length : r.comments,
    created_at: r.created_at,
    updated_at: r.updated_at,
    closed_at: r.closed_at,
    html_url: r.html_url,
    ...(r.pull_request ? { pull_request: { html_url: r.pull_request.html_url } } : {}),
  };
}

/** The sentences an issue's text ends with: who opened it and when, its state, assignees and labels. */
function issueFacts(r: Record<string, any>, row: ReturnType<typeof issueRow>, login: string): string[] {
  const kind = r.pull_request ? "Pull request" : "Issue";
  return [
    `${kind} #${r.number} opened by ${login} on ${r.created_at}, ${r.state}${r.closed_at ? ` (closed ${r.closed_at})` : ""}.`,
    row.assignees.length ? `Assigned to ${row.assignees.map((a: any) => a.login).join(", ")}.` : "",
    row.labels.length ? `Labels: ${row.labels.map((l: any) => l.name).join(", ")}.` : "",
  ].filter(Boolean);
}

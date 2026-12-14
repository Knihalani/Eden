# Plan: generalisation first

Status: written 2026-12-14, adopted (D2350); phase 1 in progress. The owner's direction: Eden must work on **any source**, any
user's data and any phrasing — not on the mailbox, the source kinds and the questions it was tuned on.

## Why now

**Tuned to one mailbox.** From D2210 to D2349 (2026-12-07 to 2026-12-14) almost every engine change was found and
checked on one real mailbox (about 16k messages) with one person's questions, typically "measured live on the copy
the same evening". Each miss got its own fix: a payment-ask ordering (D2230–D2236, D2250), a spend-by-month
enumeration (D2238–D2240), a contact enumeration (D2318–D2327), agenda and next-event shapes (D2219–D2224, D2245), a
year beside a month (D2329, D2331), typos of vouched names (D2254), role mailboxes (D2348). Many are English keyword
lists matched against the question or an item's title (`partner-ask.ts`'s payment shape is one regex of 20 words).

**Shaped around mail and calendar.** `ContextItem` itself is neutral (title, text, time, a string `meta` map), but
the structure the engine reads from `meta` is mail's and calendar's: `from`/`to`/`cc` as email addresses, threads by
subject with `Re:`/`Fwd:` stripped (`threadKeyOf`), bulk as gmail's promotions tab (`meta.category`), windows from
`meta.start`. The connector contract (D2335, `packages/sources/src/conformance.ts`) measures exactly those five mail
capabilities. A chat channel, a wiki page, an issue tracker, a CRM record, a spreadsheet row or a memory store gets
none of the structural features and falls back to text search; nothing measures how well Eden serves them.

Nothing measures whether the recent fixes hold for another person, another wording, another kind of question or
another kind of source. This plan builds that measurement first, then uses it to replace mail-shaped special cases
with general mechanisms.

## What "generalises" means here

A change generalises when its gain holds on data it was never looked at against. Four axes, each with held-out sets:

1. **Source kinds.** Mail, calendar, chat (channels and direct messages), documents and wiki pages, notes, issues and
   tickets, records (CRM, spreadsheets, tables), local files, memory stores, and an unknown MCP server whose schema
   Eden has never seen. Whole source kinds are held out: the engine is built on some and tested on others.
2. **Users and corpora.** Different people's data within a kind (e.g. many Enron mailboxes), and mixed users who hold
   several kinds at once, where the answer sits in one source and the question names another.
3. **Phrasing.** Every question in several wordings: question, imperative, lowercase, with a typo, indirect, a
   follow-up that names its subject. Score the mean and the worst wording, not the best.
4. **Question kinds.** Kinds held out whole: a mechanism built for "what did I pay X" must also serve "what did X ask
   me to send" and "what is blocked on Y".

Languages other than English are a later fifth axis: the turn gate, glossary and date reading are English today.

The headline numbers are the **generalisation gaps**: development score minus locked-test score, per axis. A change
that widens a gap is overfitting, whatever it does to the development score.

## The design principle: the engine reads roles, never a source

Every structural feature reads a **source-neutral item contract**, and each source maps into it. Mail is one mapping,
not the model.

| Role        | Mail              | Chat                      | Issue / ticket        | Doc / wiki    | Calendar            | Record            |
| ----------- | ----------------- | ------------------------- | --------------------- | ------------- | ------------------- | ----------------- |
| `author`    | From              | message author            | reporter / commenter  | last editor   | organiser           | owner             |
| `audience`  | To, Cc            | channel members / DM peer | assignee, watchers    | shared with   | attendees           | contact           |
| `container` | thread            | channel / thread          | issue                 | page / folder | calendar            | table             |
| `kind`      | message, receipt… | message                   | issue, comment        | page          | event               | the record's type |
| `times`     | sent              | posted                    | opened, due, closed   | edited        | start, end          | created, due      |
| `state`     | read, category    | —                         | open, closed, blocked | —             | accepted, cancelled | stage             |

Rules that follow from it:

- **No source names in the engine.** No `gmail`, `mailbox`, `subject`, `newsletter` or address-shaped parsing in
  `packages/engine`; that knowledge lives in the source's mapping. A test counts such references and the count may
  only go down (today: roughly 700 matches of mail- and calendar-shaped terms across engine modules, most in
  `render.ts`, `partner-verdict.ts`, `cache.ts`, `partner-delivery.ts`, `cards.ts` and `mailbox.ts`).
- **Identity is a person, not an address.** One person may appear as an email address, a chat handle and a display
  name; roles carry identities that resolve across sources.
- **Structure is a bonus, never a requirement.** A source with only title, text and a time must still work well;
  each role it does carry should measurably help.
- **An unknown source maps itself.** For an MCP server Eden has never seen, the mapping is inferred from its tool
  schema and its items' fields (dates, people, ids, nesting), not written per connector. Presets only refine it.
- **Signals are behavioural, not lexical.** "Bulk" is an author the user never engages with (D2346 already is), not a
  promotions tab; "important" is what the user acts on, not a keyword.

## Discipline

- **Splits.** Development and locked-test splits on every axis: source kinds, users, wordings, question kinds. Test
  questions are frozen by hash, written before any engine work against them, and run only at milestones. Each run goes
  in the bench ledger. Once a test set's failures have been read item by item it is spent, as the lab already does for
  held-out suites.
- **Questions not written by the engine's author.** A model reads a sample of each corpus and writes questions with
  gold answers (item ids, and the fact for each), including questions with no answer and questions whose answer
  spans two sources. A person spot checks a sample. The owner's own real questions join the development set only.
- **Ship rule.** An engine change ships when no locked-test score falls and the development gain holds on at least
  two source kinds. A gain on one source or one user is a hypothesis, not evidence.
- **Fix classes, not instances.** A miss on one question is a sample of a class; the fix names the class and is
  measured on the class's other members.
- **No new phrase lists.** No new English word list or regex that recognises a question shape or an item kind. A test
  counts such literals in the engine; the count may only go down.

## Corpora

Real public data where it exists, synthetic where it does not; never real private data in the repository. Licences
are checked before any download.

| Kind                             | Candidates                                                                               |
| -------------------------------- | ---------------------------------------------------------------------------------------- |
| Mail                             | Enron (about 150 people's mailboxes); public mailing-list archives                       |
| Chat                             | public chat logs and dialogue corpora; simulated channels with real-world message shapes |
| Issues / tickets                 | public issue trackers' exports                                                           |
| Docs / wiki                      | public wikis and documentation sets                                                      |
| Q&A threads                      | Stack Exchange data dumps                                                                |
| Calendar, notes, records, memory | the simulation (`packages/sim`), extended to emit these kinds in each person's world     |
| Unknown MCP                      | lab MCP servers with schemas Eden has never seen, wrapping the corpora above             |

The simulation's worlds become multi-source per person, so a cross-source question ("what did Dana say about the
renewal") has its gold answer in chat for one user and in mail or a ticket for another.

## Phases

| #   | Work                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Exit                                                                                                           |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| 0   | **Freeze new lanes.** No new question-shape or source-specific special case until phase 2 reports. Bug fixes and measurement only.                                                                                                                                                                                                                                                                                                                                                                                                         | The owner agrees.                                                                                              |
| 1   | **The generalisation benchmark.** Loaders that turn each corpus into lab worlds served through Eden's own source interface (and through MCP for the unknown-server arm); a question writer (model, one-time cost, or the subagent transport at $0, D1101); wording variants; the splits; a $0 retrieval-level scorer (does the answer contain the gold item within the byte budget, per wording and per source kind) and a sampled agent-level run.                                                                                        | `bun run gen:bench` reports scores per axis and source kind, the gaps, and the worst wording, with intervals.  |
| 2   | **Baseline and ablation.** Current main on every split; then each special case switched off in turn (payment, spend, contact enumeration, timed synthesis, next-event, when-ask, typo correction, role mailboxes, thread collapse, bulk demotion).                                                                                                                                                                                                                                                                                         | A table: which help on held-out sources, users and wordings, and which only on the mailbox they were built on. |
| 3   | **The source-neutral item contract.** The role model above in `@eden/protocol`; mappings for every shipped source (gmail, calendar, files, generic MCP); schema-driven inference for unknown MCP servers; the conformance harness rewritten to measure roles instead of mail fields; engine readers moved from `meta.from`/`to`/`cc`/`category`/`start` to roles, with mail scores unchanged.                                                                                                                                              | Engine source-name count falls to zero; non-mail kinds gain on the locked test; mail does not fall.            |
| 4   | **One general query plan.** Replace the lanes with one interpretation of the question over roles: entities, time window, the user's role (author, audience), the item kind, the operation (find, list, latest, count, compare). "Who have I written to about X" becomes "items I authored whose audience is someone, about X" — mail, chat and comments alike. The interpretation comes from the local model when one is configured and from a generic parser (dates, entities, roles) when not. One executor filters, orders and renders. | Matches or beats the lanes on the locked test, with smaller gaps; the lanes it replaces are deleted.           |
| 5   | **Real users, several sources.** The pilot kit (PILOT.md) on someone else's accounts, with at least two source kinds each, then the owner's, with blind marks.                                                                                                                                                                                                                                                                                                                                                                             | The first real-data paired result across users and source kinds.                                               |

## Not in this plan

Languages other than English, new agent integrations, hosted operation and further speed work. New connectors are in
scope only as mappings into the role contract. None of the rest is the constraint until the measurement above exists.

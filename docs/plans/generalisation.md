# Plan: generalisation first

Status: written 2026-12-14, proposed, nothing built. The owner's direction: Eden must work on any user's data and any
phrasing, not on the mailbox and questions it was tuned on.

## Why now

From D2210 to D2349 (2026-12-07 to 2026-12-14) almost every engine change was found and checked on one real mailbox
(about 16k messages) with one person's questions, typically "measured live on the copy the same evening". Each miss
got its own fix: a payment-ask ordering (D2230–D2236, D2250), a spend-by-month enumeration (D2238–D2240), a contact
enumeration (D2318–D2327), agenda and next-event shapes (D2219–D2224, D2245), a year beside a month (D2329, D2331),
typos of vouched names (D2254), role mailboxes (D2348). Many of them are English keyword lists matched against the
question or an item's title (`partner-ask.ts`'s payment shape is one regex of 20 words).

Nothing measures whether those fixes hold for another person, another wording or another kind of question. The
simulated suites cannot catch a regression on real mail, and the real mailbox is one user with no held-out questions.
This plan builds that measurement first, then uses it to replace the special cases with general mechanisms.

## What "generalises" means here

A change generalises when its gain holds on users, phrasings and question kinds that were never looked at while it
was built. Three axes, each with its own held-out set:

1. **Users and corpora.** Different people's data: many Enron mailboxes (real mail from about 150 people in different
   roles), the simulated worlds, and the owner's mailbox as one development user among many.
2. **Phrasing.** Every question in several wordings: question, imperative, lowercase, with a typo, indirect, a
   follow-up that names its subject. Score the mean and the worst wording, not the best.
3. **Question kinds.** Kinds held out whole. A mechanism built for "what did I pay X" must also serve a kind it was not
   built for (e.g. "what did X ask me to send").

A fourth axis, other languages, is later: the turn gate, glossary and date reading are English today.

The headline number is the **generalisation gap**: development score minus locked-test score. A change that widens it
is overfitting, whatever it does to the development score.

## Discipline

- **Splits.** Development users (about 30 Enron mailboxes plus the owner's) and locked-test users (the rest). Test
  questions are frozen by hash, written before any engine work against them, and run only at milestones. Each run goes
  in the bench ledger. Once a test set's failures have been read item by item it is spent, as the lab already does for
  held-out suites.
- **Questions not written by the engine's author.** A model reads a sample of each mailbox and writes questions with
  gold answers (thread ids, and the fact for each), including questions with no answer in the mailbox. A person spot
  checks a sample. The owner's own real questions join the development set only.
- **Ship rule.** An engine change ships when the locked-test score does not fall and the development gain holds on
  at least two corpora. A gain on one user is a hypothesis, not evidence.
- **Fix classes, not instances.** A miss on one question is a sample of a class; the fix names the class and is
  measured on the class's other members.
- **No new phrase lists.** No new English word list or regex that recognises a question shape or an item kind. A test
  counts such literals in the engine; the count may only go down.

## Phases

| # | Work | Exit |
| - | ---- | ---- |
| 0 | **Freeze new lanes.** No new question-shape special case until phase 2 reports. Bug fixes and measurement only. | The owner agrees. |
| 1 | **The generalisation benchmark.** An Enron loader that turns each mailbox into a world in the pilot's format (`pi-ab --world-file`) through the same items a gmail connector produces; a question writer (model, one-time cost, or the subagent transport at $0, D1101); phrasing variants; the user split; a $0 retrieval-level scorer (does the ask's answer contain the gold thread within the byte budget, per wording) and a sampled agent-level run. Real data never enters the repository; Enron is public. | `bun run gen:bench` reports development and test scores, the gap, and the per-wording worst case, with intervals. |
| 2 | **Baseline and ablation.** Current main on both splits; then each special-case lane switched off in turn (payment, spend, contact enumeration, timed synthesis, next-event, when-ask, typo correction, role mailboxes). | A table: which lanes help on held-out users and wordings, which only on the mailbox they were built on. |
| 3 | **One general query plan.** Replace the lanes with one interpretation of the question: entities, time window, the user's role (sender, recipient, attendee), the record kind (payment, event, message) and the operation (find, list, latest, count, compare). Record kinds come from item structure (connector metadata, sender roles, calendar type) or a learned classifier, not title regexes; the interpretation comes from the local model when one is configured and from a generic parser (dates, entities, roles) when not. One executor filters, orders and renders. | Matches or beats the lanes on the locked test, with a smaller gap; the lanes it replaces are deleted. |
| 4 | **Second real user.** The pilot kit (PILOT.md) on someone else's account, then the owner's, with blind marks. | The first real-data paired result, two users. |

## Not in this plan

Languages other than English, new connectors and agent integrations, hosted operation and further speed work. None
of them is the constraint until the measurement above exists.

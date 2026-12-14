# Question-writer instructions (generalisation benchmark, D2350)

You write test questions for a personal assistant's memory. You see a **packet**: one person's sample of items from
one of their sources (email, a forum they post on, an issue tracker). You do not see, and must not look at, the
system being tested; do not read any file other than the packet and these instructions.

## The user

The packet's `user.name` is the person whose data this is (for a forum or tracker, its most active member). Write
every question as that person would ask their assistant, in the first person ("my", "I", "me") where natural. Do not
assume the user wrote or received any particular item unless the item shows it.

## What to write

For the packet's corpus, write **20 questions**, each answered by items in the packet, of these kinds:

- `lookup`: a specific fact stated in one item (an amount, a decision, a reason, a place, a recommendation).
- `who`: who did something (who sent, asked, proposed, answered, reported, was assigned) in one item.
- `when`: when something happened or is due, as stated in or dated by one item.
- `list` (only when the packet's `split` is `test`): several items (2 to 5) that share one person, topic or thread;
  the question asks for all of them ("which ... have ...", "list the ...").

For `split: dev`, write about 7 `lookup`, 7 `who` and 6 `when`. For `split: test`, write 5 of each of the four.

Each question needs:

- `gold`: the `key` of the item(s) that answer it (one for lookup/who/when; 2–5 for list).
- `evidence`: for lookup/who/when, a short span copied **verbatim** from the gold item's `text` (8–80 characters,
  exact characters, no ellipsis) that contains or directly supports the answer. For list, one verbatim span per gold
  item, in the same order as `gold`.
- `answer`: the answer in a few words.
- `wordings`: the same question four ways:
  - `question`: a natural, complete question.
  - `imperative`: an instruction ("Find ...", "Pull up ...", "Tell me ...").
  - `terse`: lowercase, few words, how someone types in a hurry, with one plausible typo in a content word.
  - `indirect`: the user's situation or need, without the item's distinctive title words ("I'm meeting the
    pipeline people tomorrow, did anyone ever confirm the capacity numbers?").

## Rules

- Prefer facts a person would really need again. Skip boilerplate, signatures, disclaimers and mass newsletters.
- A question must be answerable by its gold item alone (for list, by its gold items together) and should not be
  equally answered by many other items in the packet.
- Never copy an item's subject or title verbatim into a wording; name people and things the way the user would.
- Spread the questions across different items, people and dates in the packet; use each item at most twice.
- English only. No answers inside the wordings.

## Output

Write one JSON file per packet to the path you are given, exactly this shape and nothing else:

```json
{
  "corpus": "<the packet's corpus>",
  "questions": [
    {
      "id": "q01",
      "kind": "lookup",
      "gold": ["<item key>"],
      "evidence": ["<verbatim span>"],
      "answer": "<few words>",
      "wordings": { "question": "...", "imperative": "...", "terse": "...", "indirect": "..." }
    }
  ]
}
```

`evidence` is always an array (one span for lookup/who/when). Check before writing that every `gold` key is in the
packet and every evidence span occurs verbatim in that item's `text`.

import { describe, expect, test } from "bun:test";
import type { Corpus } from "./corpus";
import { addressed, decodeQuotedPrintable, displayName, mailItem } from "./enron";
import { openHarness, TermIndex } from "./harness";
import { plain } from "./public";
import { meanCi, Resolver, scoreAnswer, type Question } from "./score";

const RAW = `Message-ID: <1.2@thyme>
Date: Wed, 30 Jan 2002 14:26:13 -0800 (PST)
From: dana.ito@enron.com
To: lee.park@enron.com, sam.roe@enron.com
Subject: Pipeline capacity for March
Content-Transfer-Encoding: quoted-printable
X-From: Ito, Dana </O=ENRON/OU=NA/CN=RECIPIENTS/CN=DITO>
X-To: Park, Lee </O=ENRON/CN=LPARK>, Roe, Sam </O=ENRON/CN=SROE>

We confirmed 450 MMcf/d on the=20
Transwestern line for March.=
 Thanks.
`;

describe("gen loaders", () => {
  test("an Enron message becomes the gmail connector's item: subject, decoded body, addressing tail and meta", () => {
    const item = mailItem(RAW)!;
    expect(item.sourceId).toBe("gmail");
    expect(item.title).toBe("Pipeline capacity for March");
    expect(item.text).toContain("450 MMcf/d on the \nTranswestern line for March. Thanks.");
    expect(item.text).toContain("From: Dana Ito <dana.ito@enron.com>");
    expect(item.meta?.to).toBe("Lee Park <lee.park@enron.com>, Sam Roe <sam.roe@enron.com>");
    expect(item.updatedAt).toBe(Date.parse("Wed, 30 Jan 2002 14:26:13 -0800"));
  });

  test("names, addresses and encodings read as the connectors would hand them", () => {
    expect(displayName("Kaminski, Vince J </O=ENRON/OU=NA/CN=RECIPIENTS/CN=VKAMINS>")).toBe("Vince J Kaminski");
    expect(addressed("a@x.com, b@y.com", "only one name")).toBe("a@x.com, b@y.com");
    expect(decodeQuotedPrintable("a=20b=\nc")).toBe("a bc");
    expect(plain("<p>One &amp; two</p><p>three</p>")).toBe("One & two\nthree");
  });

  test("a message with no Message-ID or date is skipped", () => {
    expect(mailItem("Subject: x\n\nbody")).toBeNull();
  });
});

describe("gen harness and scorer", () => {
  const now = Date.UTC(2024, 0, 10);
  const corpus: Corpus = {
    id: "t:one",
    origin: "t",
    user: { name: "Lee Park", addresses: ["lee.park@x.com"] },
    now,
    sources: [
      {
        id: "gmail",
        kind: "mail",
        description: "mail",
        items: [
          {
            id: "gmail:m1",
            sourceId: "gmail",
            ref: "m1",
            title: "Pipeline capacity for March",
            text: "We confirmed 450 MMcf/d on the Transwestern line.\nFrom: Dana Ito <dana@x.com>",
            updatedAt: now - 86_400_000,
            meta: { from: "Dana Ito <dana@x.com>", to: "Lee Park <lee.park@x.com>" },
          },
        ],
      },
      {
        id: "forum",
        kind: "forum",
        description: "forum",
        items: [
          {
            id: "forum:9",
            sourceId: "forum",
            ref: "9",
            title: "Which glue for outdoor oak?",
            text: "Use a polyurethane glue rated for exterior work.",
            url: "https://forum.example/q/9",
            updatedAt: now - 3_600_000,
            meta: {
              row: JSON.stringify({
                question_id: 9,
                title: "Which glue for outdoor oak?",
                body: "<p>Use a polyurethane glue rated for exterior work.</p>",
                owner: { display_name: "Robin" },
                link: "https://forum.example/q/9",
              }),
            },
          },
        ],
      },
    ],
  };
  const q = (gold: string, evidence: string): Question => ({
    id: "q",
    kind: "lookup",
    gold: [gold],
    evidence: [evidence],
    answer: "",
    wordings: { question: "", imperative: "", terse: "", indirect: "" },
  });

  test("a first-party mail source and an unfamiliar MCP forum both answer, and citations resolve to corpus items", async () => {
    const h = await openHarness(corpus, { ticks: 50 });
    try {
      expect(h.copy).toMatchObject({ gmail: 1, forum: 1 });
      const resolver = new Resolver(corpus);
      const mail = await h.ask("What pipeline capacity did Dana confirm?");
      expect(scoreAnswer(q("gmail:m1", "450 MMcf/d"), mail, resolver)).toMatchObject({ cited: 1, shown: 1 });
      const forum = await h.ask("which glue for outdoor oak");
      expect(scoreAnswer(q("forum:9", "polyurethane glue"), forum, resolver).cited).toBe(1);
    } finally {
      await h.close();
    }
  });

  test("the connector search ranks by distinct words, newest first among ties", () => {
    const idx = new TermIndex([
      { title: "a", text: "oak glue", time: 1 },
      { title: "b", text: "oak", time: 3 },
      { title: "c", text: "oak", time: 2 },
    ]);
    expect(idx.search("oak glue", [], 3)).toEqual([0, 1, 2]);
  });

  test("the bootstrap interval brackets the mean and is reproducible", () => {
    const xs = [1, 0, 1, 1, 0, 1, 0, 1];
    const a = meanCi(xs);
    expect(a.lo).toBeLessThanOrEqual(a.mean);
    expect(a.hi).toBeGreaterThanOrEqual(a.mean);
    expect(meanCi(xs)).toEqual(a);
  });
});

describe("gen answered score", () => {
  test("a when-answer's day is found in any common form, a who-answer's name by its words", async () => {
    const { dayOf, namesDay, namesWho } = await import("./score");
    const day = dayOf("Thursday, January 3, 2002 at 8:30")!;
    expect(day).toEqual({ y: 2002, m: 1, d: 3 });
    expect(namesDay("Meeting (with Lee, 2002-01-03): …", day)).toBe(true);
    expect(namesDay("on Jan 3, 2002 we met", day)).toBe(true);
    expect(namesDay("on 3 January 2002", day)).toBe(true);
    expect(namesDay("on 1/3/02", day)).toBe(true);
    expect(namesDay("on 2002-01-13", day)).toBe(false);
    expect(dayOf("30 May 2020")).toEqual({ y: 2020, m: 5, d: 30 });
    expect(namesWho("Post (by Marcin Nabiałek, 2019-03-02)", "Marcin Nabiałek")).toBe(true);
    expect(namesWho("Post (by Marcin, 2019-03-02)", "Marcin Nabiałek (the asker)")).toBe(true);
    expect(namesWho("Post by Martin", "Marcin Nabiałek")).toBe(false);
  });
});

import { SourceMap } from "@eden/graph";
import { Budget, FakeModel, type ChatRequest, type Model } from "@eden/llm";
import type { AgentEvent, ContextItem } from "@eden/protocol";
import type { Source } from "@eden/sources";
import { ItemCache } from "./cache";
import { CORE_CONFIG } from "./parts";
import { ContextPartner, type PushPoolReport } from "./partner";
import { PushChecker } from "./push-check";
import type { TurnGate } from "./turn-gate";

export const NOW = Date.parse("2026-10-27T09:00:00Z");
export const item = (id: string, title: string, text: string, ageH = 30, sourceId = "mail"): ContextItem => ({
  id: `${sourceId}:${id}`,
  sourceId,
  ref: id,
  title,
  text,
  updatedAt: NOW - ageH * 3_600_000,
});

export const hourOldItem = (id: string, title: string, text: string): ContextItem => item(id, title, text, 1);

/** The pool's item numbers (1-based) the prompt gave each id, read back from the user turn. */
export const promptNumbers = (req: ChatRequest): Map<string, number> => {
  const out = new Map<string, number>();
  for (const m of req.messages.at(-1)!.content.matchAll(/<item n="(\d+)"[^>]*>([^:]*):/g)) out.set(m[2]!, Number(m[1]));
  return out;
};

export const saying = (yes: string[], hits: string, extra = "", answers: string[] = []) =>
  new FakeModel((req) => {
    const n = promptNumbers(req);
    const titles = [...new Set([...yes, ...answers])].filter((t) => n.has(t));
    const entries = titles.map(
      (t) => `{"i":${n.get(t)},"on":"${t}","hits":"${hits}","act":${yes.includes(t)},"ans":${answers.includes(t)}}`,
    );
    return `{"items":[${entries.join(",")}${extra}]}`;
  });

/** A check that names the first prompt item satisfying `hit`. */
export const sayingWhere = (hit: (title: string) => boolean, hits = "the request") =>
  new FakeModel((req) => {
    const n = promptNumbers(req);
    const title = [...n.keys()].find(hit);
    const entries = title ? `{"i":${n.get(title)},"on":"${title}","hits":"${hits}","act":true}` : "";
    return `{"items":[${entries}]}`;
  });

export const pushSetup =
  (defaults: ContextItem[], base: Partial<typeof CORE_CONFIG> = { pushCheck: true }) =>
  (
    config: Partial<typeof CORE_CONFIG>,
    model: Model | null = null,
    pools?: PushPoolReport[],
    items = defaults,
    gate?: TurnGate | null,
    overrides: { checker?: PushChecker; source?: Source } = {},
  ) => {
    const source = overrides.source ?? { id: "mail", kind: "test", description: "Mail", search: async () => items };
    const checker = overrides.checker ?? (model ? new PushChecker({ model, budget: new Budget() }) : undefined);
    return new ContextPartner({
      sources: async () => [source],
      sourceMap: new SourceMap(),
      cache: new ItemCache(),
      budget: new Budget(),
      model: null,
      now: () => NOW,
      config: {
        ...CORE_CONFIG,
        askReader: true,
        readerPush: true,
        readerGate: true,
        confidentScore: 99,
        fallbackMatchedTerms: 99,
        pushCandidates: 2,
        ...base,
        ...config,
      },
      ...(checker ? { checker } : {}),
      ...(gate !== undefined ? { turnGate: gate } : {}),
      ...(pools ? { onPushPool: (r: PushPoolReport) => pools.push(r) } : {}),
    });
  };

export const ref = { tenantId: "t", userId: "u1", sessionId: "s1" };
export const handedWith =
  (request: string) =>
  async (p: ContextPartner, text = request, at = ref): Promise<string[]> => {
    await p.observe({ ...at, at: NOW, kind: "user_message", text } as AgentEvent, { waitMs: 2_000 });
    const got = p.takePending(at).find((x) => x.reason.startsWith("candidates:"));
    return got ? got.citations.map((c) => c.itemId) : [];
  };

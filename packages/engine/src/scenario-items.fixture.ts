import { readFileSync } from "node:fs";
import type { ContextItem } from "@eden/protocol";

/** Every item (an object with a string title and text) in the eval's scenarios. */
export function scenarioItems(options: { keepSourceId?: boolean; keepUpdatedAt?: boolean } = {}): ContextItem[] {
  const dir = new URL("../../eval/scenarios/", import.meta.url).pathname;
  const out: ContextItem[] = [];
  const walk = (v: unknown) => {
    if (Array.isArray(v)) for (const x of v) walk(x);
    else if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      if (typeof o.title === "string" && typeof o.text === "string") {
        out.push({
          id: String(o.id ?? "x"),
          sourceId: options.keepSourceId ? String(o.sourceId ?? "s") : "s",
          ref: "r",
          title: o.title,
          text: o.text,
          ...(options.keepUpdatedAt && typeof o.updatedAt === "number" ? { updatedAt: o.updatedAt } : {}),
        });
      }
      for (const x of Object.values(o)) walk(x);
    }
  };
  for (const f of new Bun.Glob("**/*.json").scanSync(dir)) walk(JSON.parse(readFileSync(`${dir}${f}`, "utf8")));
  return out;
}

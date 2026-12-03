/** Dump exact TypeScript filter selections for token-level analysis. */
import { readFileSync, writeFileSync } from "node:fs";
import { sanitizeForStore } from "@eden/redact";
import { loadToolFilter } from "../../../proxy/src/toolfilter";

const [artifact, out, ...files] = process.argv.slice(2);
if (!artifact || !out || !files.length)
  throw new Error("usage: bun dump_selections.ts toolfilter.bin out.jsonl rows.jsonl [...]");
const filter = loadToolFilter(artifact);
if (!filter) throw new Error(`could not load ${artifact}`);
const rows = [];
for (const file of files) {
  for (const line of readFileSync(file, "utf8").trim().split("\n")) {
    const row = JSON.parse(line);
    const got = filter.filter(row.intent, row.tool, row.args, row.output);
    rows.push({
      source: file,
      id: row.id,
      family: row.family,
      intent: sanitizeForStore(row.intent),
      args: sanitizeForStore(row.args),
      output: sanitizeForStore(row.output),
      positive: row.positive ?? [],
      support: row.support ?? [],
      hard_negative: row.hard_negative ?? [],
      none: !!row.none,
      required_spans: Object.fromEntries(
        Object.entries(row.required_spans ?? {}).map(([line, spans]) => [
          line,
          Array.isArray(spans) ? spans.map((span) => sanitizeForStore(String(span))) : spans,
        ]),
      ),
      selected: got.lines,
      text: sanitizeForStore(got.text),
      confidentNull: !!got.confidentNull,
    });
  }
}
writeFileSync(out, rows.map((x) => JSON.stringify(x)).join("\n") + "\n");

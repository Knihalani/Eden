/** Measure the exported filter against a captured real Hermes/OpenAI-chat request dump. */
import { readFileSync } from "node:fs";
import { sanitizeForStore } from "@eden/redact";
import { loadToolFilter } from "../../../proxy/src/toolfilter";
import { toolOutputDecisions } from "../../../proxy/src/proxy";

const [artifact, dump, minBytesRaw = "400"] = process.argv.slice(2);
if (!artifact || !dump) throw new Error("usage: bun eval_hermes_dump.ts toolfilter.bin dump.jsonl [minBytes]");
const filter = loadToolFilter(artifact);
if (!filter) throw new Error(`could not load ${artifact}`);
const minBytes = Number(minBytesRaw);
const rows = readFileSync(dump, "utf8")
  .trim()
  .split("\n")
  .map((x) => JSON.parse(x));
let input = 0;
let output = 0;
let count = 0;
for (const [requestIndex, row] of rows.entries()) {
  const decisions = toolOutputDecisions(row.body?.messages ?? [], filter, minBytes);
  for (const d of decisions) {
    input += d.inputBytes;
    output += d.outputBytes;
    count++;
    console.log(
      JSON.stringify({
        requestIndex,
        tool: d.tool,
        inputBytes: d.inputBytes,
        outputBytes: d.outputBytes,
        inputLines: d.inputLines,
        outputLines: d.outputLines,
        text: sanitizeForStore(d.text),
      }),
    );
  }
}
console.log(
  JSON.stringify({ decisions: count, inputBytes: input, outputBytes: output, byteRatio: output / Math.max(1, input) }),
);

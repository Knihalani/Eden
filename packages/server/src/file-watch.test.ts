import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPartner, createHandler } from "./index";
import { FileSource } from "@eden/sources";

// D2187: a file source watches its own tree. Armed as the server arms it, an edit to a note is visible in the
// answer within a second — before it waited for the floor poll (hours). The chain is the watch, the shared
// notice fan-out and the dropped search pages together; a unit of any one of them proves nothing.

const KEY = "k_watchtest_0123456789";
const dir = mkdtempSync(join(tmpdir(), "eden-filewatch-"));
writeFileSync(join(dir, "family.md"), "Mum's birthday is March 14.\n");
const files = new FileSource("notes", "local files", { paths: [dir] });
const partner = buildPartner({ sources: async () => [files], model: null });
const eden = Bun.serve({ port: 0, fetch: createHandler(partner, { keys: new Map([[KEY, "acme"]]), dev: false }) });
afterAll(() => {
  eden.stop(true);
  partner.stopSync();
  rmSync(dir, { recursive: true, force: true });
});

test("an edit to a watched file is answered within a second of landing", async () => {
  files.watchChanges(() => partner.sharedSourceChanged("notes"));
  const ask = async () => {
    const r = await fetch(`${eden.url.href}v1/ask`, {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ question: "When is mum's birthday?", userId: "me", sessionId: "s", limit: 3 }),
    });
    return JSON.stringify(await r.json());
  };
  expect(await ask()).toContain("March 14");
  writeFileSync(join(dir, "family.md"), "Mum's birthday is now April 22.\n");
  // Bounded polls, never a wall-clock assertion (the tail owns those): the notice should land within a second,
  // and twenty 150 ms polls is three of them — a miss means the chain is broken, not slow.
  let seen = "";
  for (let i = 0; i < 20 && !seen.includes("April 22"); i++) {
    seen = await ask();
    if (!seen.includes("April 22")) await new Promise((r) => setTimeout(r, 150));
  }
  expect(seen).toContain("April 22");
  expect(seen).not.toContain("March 14");
}, 10000);

test("a new file in a watched directory is found without a restart", async () => {
  const ask = async (q: string) => {
    const r = await fetch(`${eden.url.href}v1/ask`, {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ question: q, userId: "me", sessionId: "s", limit: 3 }),
    });
    return JSON.stringify(await r.json());
  };
  writeFileSync(join(dir, "work.md"), "The project deadline is December 19.\n");
  let seen = "";
  for (let i = 0; i < 20 && !seen.includes("December 19"); i++) {
    seen = await ask("What is the project deadline?");
    if (!seen.includes("December 19")) await new Promise((r) => setTimeout(r, 150));
  }
  expect(seen).toContain("December 19");
}, 10000);

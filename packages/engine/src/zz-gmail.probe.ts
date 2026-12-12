import { GmailSource } from "../../sources/src/google-source";
import { readFileSync } from "node:fs";

const d = JSON.parse(readFileSync("/home/ubuntu/eden-hermes-home/user-sources.json", "utf8"));
const spec = d.users["local/kaiav"].find((s: any) => s.kind === "gmail");
const src = new GmailSource(spec.id, spec.description, {
  tokens: {
    accessToken: spec.accessToken,
    refreshToken: spec.refreshToken,
    clientId: spec.clientId,
    clientSecret: spec.clientSecret,
    expiresAt: spec.expiresAt,
  },
} as any);
try {
  const page = await (src as any).list(
    { tenantId: "local", userId: "kaiav" },
    undefined,
    5,
    new AbortController().signal,
  );
  const items = page?.items ?? [];
  console.log("LIST OK — items:", Array.isArray(items) ? items.length : JSON.stringify(page).slice(0, 200));
  if (Array.isArray(items) && items[0])
    console.log("first id:", items[0].id, "| ref:", items[0].ref, "| at:", items[0].at);
} catch (e) {
  console.log("LIST FAILS:", e instanceof Error ? e.message : e);
}
process.exit(0);

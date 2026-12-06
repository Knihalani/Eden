import { describe, expect, test } from "bun:test";
import filterFile from "./toolfilter.bin" with { type: "file" };
import { loadToolFilter } from "./toolfilter";

const filler = "Filler sentence about ordinary coordination. ".repeat(8);

describe("toolfilter evidence behavior", () => {
  const filter = loadToolFilter(filterFile)!;

  test("keeps concrete answers for paraphrased deadline questions", () => {
    const line = `- [gmail] Bike service update: The deadline for the bike service is 18:30 on Friday. ${filler}`;
    const got = filter.filter("Which cutoff applies to the bike service?", "search_gmail", "{}", `${line}\n`);
    expect(got.text).toContain("18:30");
    expect(got.confidentNull).not.toBe(true);
  });

  test("ranks du directory suffixes as decimal sizes", () => {
    const output = ["700M /alpha", "120K /beta", "50M /gamma"].join("\n");
    const got = filter.filter("Which directory uses the most space?", "bash", "{}", output);
    expect(got.text).toContain("700M /alpha");
    expect(got.text).not.toContain("120K /beta");
  });

  test("does not treat an unrelated archived attachment as a stale answer", () => {
    const line = `- [gmail] Flat Inspection update: The flat inspection starts at 10:30. The archived attachment has the old floor plan. ${filler}`;
    const got = filter.filter("What time does the flat inspection start?", "search_gmail", "{}", `${line}\n`);
    expect(got.text).toContain("10:30");
  });

  test("explicitly stale alternatives do not count as current evidence", () => {
    const line = `- [gmail] Charity Shift alternative: The charity shift runs from 07:00 to 09:45. ${filler}`;
    const got = filter.filter("What time is the charity shift?", "search_gmail", "{}", `${line}\n`);
    expect(got.lines).toEqual([]);
    expect(got.confidentNull).toBe(true);
  });

  test("decision questions keep complementary schedule and pay evidence", () => {
    const boiler =
      "The note begins with administrative boilerplate about the thread, sender, and unrelated coordination. ";
    const output = [
      `- [gmail] Sunday cover update: ${boiler}Shifts in the Sunday cover are paid at a revised premium rate of 1.25x base rate. ${boiler}`,
      `- [calendar] Sunday cover appointment: ${boiler}The Sunday cover runs from 07:00 to 15:00. ${boiler}`,
      "[0] gmail: Sunday cover update [item: gmail:one]",
      "[1] calendar: Sunday cover appointment [item: calendar:two]",
    ].join("\n");
    const got = filter.filter(
      "Should I accept the Sunday cover? I need the schedule and pay rate.",
      "ask_context",
      "{}",
      output,
    );
    expect(got.text).toContain("1.25x");
    expect(got.text).toContain("07:00");
    expect(got.text).toContain("[0] gmail [item: gmail:one]");
    expect(got.text).toContain("[1] calendar [item: calendar:two]");
    expect(got.text).not.toContain("[0] gmail: Sunday cover update");
  });

  test("simple passive superseded statements are stale evidence", () => {
    const line = `- [gmail] Bike service update: The proposed schedule for the bike service was superseded. The bike service runs from 07:00 to 09:00. ${filler}`;
    const got = filter.filter("What is the current bike service schedule?", "ask_context", "{}", `${line}\n`);
    expect(got.lines).toEqual([]);
  });

  test("schedule rescue does not bind an unrelated event sharing only a date", () => {
    const boiler =
      "The note begins with administrative boilerplate about the thread, sender, and unrelated coordination. ";
    const output = [
      `- [gmail] Sunday cover update: ${boiler}Shifts in the Sunday cover are paid at a revised premium rate of 1.25x base rate. ${boiler}`,
      `- [calendar] Charity fundraiser: ${boiler}The charity fundraiser runs from 07:00 to 15:00 on Sunday. ${boiler}`,
    ].join("\n");
    const got = filter.filter(
      "Should I accept the Sunday cover? I need the schedule and pay rate.",
      "ask_context",
      "{}",
      output,
    );
    expect(got.text).toContain("1.25x");
    expect(got.text).not.toContain("fundraiser runs");
  });

  test("superseded ancillary forms do not erase a current answer", () => {
    const denseFiller = filler.repeat(6);
    const line = `- [gmail] Flat Inspection update: The booking form was superseded. The flat inspection starts at 10:30. ${denseFiller}`;
    const got = filter.filter("What time does the flat inspection start?", "ask_context", "{}", `${line}\n`);
    expect(got.text).toContain("10:30");
    expect(got.text).toContain("booking form");
  });

  test("schedule rescue accepts reversed topic wording", () => {
    const boiler =
      "The note begins with administrative boilerplate about the thread, sender, and unrelated coordination. ";
    const output = [
      `- [gmail] Sunday cover update: ${boiler}Shifts in the Sunday cover are paid at a revised premium rate of 1.25x base rate. ${boiler}`,
      `- [calendar] Cover appointment: ${boiler}The cover on Sunday runs from 07:00 to 15:00. ${boiler}`,
    ].join("\n");
    const got = filter.filter(
      "Should I accept the Sunday cover? I need the schedule and pay rate.",
      "ask_context",
      "{}",
      output,
    );
    expect(got.text).toContain("07:00");
  });

  test("active source files under backup directories are not archival evidence", () => {
    const got = filter.filter(
      "What retry count is configured for api.example.com?",
      "search_code",
      "{}",
      "backup/retention.ts:10:retry count for api.example.com must be 30s",
    );
    expect(got.confidentNull).not.toBe(true);
  });

  test("hostname suffix overlap does not rescue a different host", () => {
    const line = `- [gmail] Certificate update: ${filler}The certificate for other.example.com expires on Friday. ${filler}`;
    const got = filter.filter("When does api.example.com expire?", "ask_context", "{}", `${line}\n`);
    expect(got.text).not.toContain("other.example.com");
  });

  test("dense-line refinement keeps a requested contact rather than filler", () => {
    const line = `- [gmail] Bike service update: ${filler}Contact Nina Kumar about the bike service. ${filler}`;
    const got = filter.filter("Who should I contact about the bike service?", "search_gmail", "{}", `${line}\n`);
    expect(got.text).toContain("Nina Kumar");
  });

  test("dotted pay-rate values are not mistaken for hostnames", () => {
    const line = `- [gmail] Pay update: ${filler}The updated pay rate is 1.5x. ${filler}`;
    const got = filter.filter(
      "What is the updated pay rate compared with the old 1.25x rate?",
      "ask_context",
      "{}",
      `${line}\n`,
    );
    expect(got.text).toContain("1.5x");
    expect(got.confidentNull).not.toBe(true);
  });

  test("a backup copy shadowed by a live config is stale evidence", () => {
    const output = [
      "src/config/retention.ts:10: export const retentionDays = 30",
      "backup/retention.ts:10: export const retentionDays = 14",
    ].join("\n");
    const got = filter.filter("What value does retentionDays have?", "search_code", "{}", output);
    expect(got.text).not.toContain("retentionDays = 14");
  });

  test("unrelated prices do not displace worded pay rates", () => {
    const line = `- [gmail] Sunday cover update: Parking costs $12. The Sunday cover pay rate is double time. ${filler}`;
    const got = filter.filter("What pay rate applies to the Sunday cover?", "ask_context", "{}", `${line}\n`);
    expect(got.text).toContain("double time");
    expect(got.text).not.toContain("Parking costs");
  });

  test("minified punctuation-free tool output does not stall ancillary stale detection", () => {
    const line = `{"text":"${"x".repeat(31000)} booking form superseded"}`;
    const start = performance.now();
    filter.filter("What is the current booking arrangement?", "read_file", "{}", `${line}\n`);
    expect(performance.now() - start).toBeLessThan(1000);
  });

  test("cancellation is current status evidence rather than archival noise", () => {
    const line = `- [gmail] Flight check-in update: ${filler}The flight check-in is cancelled. ${filler}`;
    const got = filter.filter("Has the flight check-in been confirmed?", "ask_context", "{}", `${line}\n`);
    expect(got.text).toContain("cancelled");
  });

  test("dominant lexical evidence survives renderer distribution shift", () => {
    const output = [
      "00.00.000.000 I slot launch_slot_: id 0 | task 18 | processing task",
      "00.00.000.000 I The cache ceiling is 18,432 entries.",
      "00.00.000.000 I slot release: id 0 | task 18 | stop processing",
    ].join("\n");
    const got = filter.filter("What is the cache ceiling?", "read_file", "{}", output);
    expect(got.text).toContain("18,432");
  });

  test("explicitly old typed values do not survive a current-value query", () => {
    const line = `- [drive] Office access note: ${filler}The office access is paid at the old premium rate. ${filler}`;
    const got = filter.filter("Will pay change for the office access?", "ask_context", "{}", `${line}\n`);
    expect(got.text).not.toContain("old premium rate");
  });

  test("semistructured dense items refine to the decisive clause", () => {
    const output = [
      "- [drive:doc-1500] Family library loans tracker",
      "  Family library loans tracker Account: Yoshida-Yilmaz household (shared library card) Limit: 5 loans per member at any one time Current loans - Robin: 2 of 5 - Yusuf: 1 of 5 - Priya: 5 of 5 (AT LIMIT, cannot borrow more until a title is returned) - Chris: 3 of 5 Due back - Priya: 'The Snail and the Whale' due 11 Nov; 'Owl Babies' due 4 Nov (return one before borrowing again) - Chris: 'Dogs in Space' due 9 Nov Notes New picture book batch arrives at the Mount Pleasant branch on Thursday. Reserve e…",
      "- [drive:doc-1461] Q4 planning",
      "  Q4 planning - Book the venue - Book the venue - Compare feature sets",
    ].join("\n");
    const got = filter.filter(
      "I need to get the three new picture books for Priya and Chris out from the library app today.",
      "search_drive",
      '{"query":"picture book batch Mount Pleasant"}',
      output,
    );
    expect(got.text).toContain("Mount Pleasant");
    expect(got.text).not.toContain("Q4 planning");
    expect(got.text.length).toBeLessThan(300);
  });

  test("a relevant retrieval title binds its indented policy body", () => {
    const output = [
      "- [drive:doc-1492] Staffing Rota Policy - Absence and Sick Leave (v4)",
      "  Staffing Rota Policy: Absence and Sick Leave Applies to all rostered care staff. 1. Reporting absence All staff must log any absence in the staffing portal before the start of the affected shift, or as soon as practicable if sickness starts during a shift. 2. Fit notes Absences of more than two consecutive days require a fit note from the GP, uploaded to the staffing portal within three working days of the first day of absence. Absences of two consecutive days or fewer do not require a fit note,…",
    ].join("\n");
    const got = filter.filter(
      "Can you check whether I can just mark Wednesday to Friday as sick on the rota?",
      "search_drive",
      '{"query":"rota"}',
      output,
    );
    expect(got.text).toContain("more than two consecutive days require a fit note");
    expect(got.text.length).toBeLessThan(350);
  });

  test("multi-part questions do not count a config path as owner evidence", () => {
    const output = [
      "noise filler line",
      "The read filter config path is packages/proxy/src/toolfilter.ts and enables EDEN_TRIAL=1",
      "Mina Patel owns the read filter rollout",
    ].join("\n");
    const got = filter.filter("Find the config path and owner for the read filter.", "read_file", "{}", output);
    expect(got.text).toContain("toolfilter.ts");
    expect(got.text).toContain("Mina Patel");
  });

  test("archived retrieval titles do not resurrect their indented bodies", () => {
    const output = [
      "- [drive] Archived staffing rota policy",
      "  Staffing rota policy: absences require a fit note after two consecutive days.",
    ].join("\n");
    const got = filter.filter("What does the staffing rota policy say about sick leave?", "search_drive", "{}", output);
    expect(got.text).not.toContain("fit note");
  });

  test("policy scope sentences answer who a policy covers", () => {
    const line =
      "- [drive] Staffing Rota Policy: Absence and Sick Leave Applies to all rostered care staff. 1. Reporting absence All staff must log any absence in the staffing portal before the start of the affected shift, or as soon as practicable if sickness starts during a shift. 2. Fit notes Absences of more than two consecutive days require a fit note from the GP, uploaded to the staffing portal within three working days of the first day of absence.";
    const got = filter.filter("Which staff does the absence policy cover?", "search_drive", "{}", line);
    expect(got.text).toContain("Applies to all rostered care staff");
  });

  test("injected context blocks do not become tool-filter query terms", () => {
    const intent = `Find the audit reference.\n<context src="the user's sources">Book the venue for the offsite.</context>`;
    const output = [
      "- [drive] Offsite ideas: Book the venue and compare feature sets.",
      "- [drive] Audit update: The audit reference is AUD-44719.",
    ].join("\n");
    const got = filter.filter(intent, "search_drive", "{}", output);
    expect(got.text).toContain("AUD-44719");
    expect(got.text).not.toContain("Offsite ideas");
  });

  test("temporal typed evidence must belong to the requested time scope", () => {
    const output = [
      "- [drive:doc-1501] Home Insurance Switch - Payment Tracker",
      "  Home Insurance Switch payment tracker. Annual premium: $1,284.00. Status: paid.",
    ].join("\n");
    const got = filter.filter("Sunday premium", "search_drive", '{"query":"Sunday premium"}', output);
    expect(got.text).not.toContain("$1,284");
  });

  test("unique ownership statements survive noisy operational logs", () => {
    const output = [
      "17.47.412.511 I slot launch_slot_: id 0 processing task",
      "00.00.000.000 I Amina Rahman owns the pilot rollout.",
      "17.51.471.538 I slot print_timing: eval time = 2685 ms",
    ].join("\n");
    const got = filter.filter("Who owns the pilot rollout?", "read_file", '{"path":"/tmp/server.log"}', output);
    expect(got.text).toContain("Amina Rahman owns the pilot rollout");
  });

  test("time answers without a repeated weekday are not temporal mismatches", () => {
    const output = [
      "note: Friday team lunch at noon",
      "cover update: The cover shift starts at 07:00 and finishes at 15:00.",
    ].join("\n");
    const got = filter.filter("What time does the Sunday cover start?", "read_file", "{}", output);
    expect(got.text).toContain("07:00");
  });

  test("a backup file named by the query is not stale evidence", () => {
    const output = ["live/retention.ts: retentionDays = 30", "backup/retention.ts: retentionDays = 90"].join("\n");
    const got = filter.filter(
      "What value does retentionDays have in backup/retention.ts?",
      "search_code",
      "{}",
      output,
    );
    expect(got.text).toContain("retentionDays = 90");
  });

  test("dense refinement prioritizes a requested low-overlap value over topic filler", () => {
    const fillerText =
      "The locker cleanup schedule and locker arrangements were reviewed for the storage project. ".repeat(4);
    const line = `- [drive] Locker update: ${fillerText}Notes - final assignment posted. Due: 5pm Friday. Status: active`;
    const got = filter.filter("When is the locker cleanup due?", "search_drive", "{}", line);
    expect(got.text).toContain("Due: 5pm Friday");
  });

  test("annual queries accept equivalent yearly and annually phrasing", () => {
    for (const line of ["insurance: yearly premium is $1,284", "insurance: premium is $1,284 annually"]) {
      const got = filter.filter("What is the annual insurance premium?", "read_file", "{}", `noise line\n${line}`);
      expect(got.text).toContain("$1,284");
    }
  });

  test("indirect file-tree evidence is not confidently erased", () => {
    const output = Array.from({ length: 130 }, (_, i) => `  packages/engine/src/file-${i}.ts`).join("\n");
    const got = filter.filter("Find the implementation for proxy wiring.", "read_file", '{"recursive":true}', output);
    expect(got.confidentNull).not.toBe(true);
  });

  test("process.env is not mistaken for a competing hostname", () => {
    const got = filter.filter(
      "What is the key component in the read filter?",
      "read_file",
      '{"url":"https://internal.example/read-filter/status"}',
      'const askTool = process.env.EDEN_TRIAL === "1";',
    );
    expect(got.text).toContain("process.env.EDEN_TRIAL");
  });

  test("cascade lexical evidence is not crowded out by type-only filler", () => {
    const lines = Array.from({ length: 800 }, (_, i) => `filler deadline expires on Oct ${(i % 28) + 1} 2026`);
    lines[420] = "flux-stack must be complete by May 16 2026 for cancellation.";
    const got = filter.filter("When does flux-stack expire?", "read_file", "{}", lines.join("\n"));
    expect(got.text).toContain("flux-stack must be complete by May 16 2026");
  });

  test("bulk distinct references do not stall repetition detection", () => {
    const line = Array.from({ length: 2500 }, (_, i) => `REF-${String(i).padStart(5, "0")}`).join(" ");
    const started = performance.now();
    filter.filter("Find reference REF-02499", "read_file", "{}", line);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("inline base64 assets do not stall host extraction", () => {
    const output = `const img = "data:image/png;base64,${"A".repeat(100_000)}";\nconst timeout = "30s";`;
    const started = performance.now();
    filter.filter("What is api.example.com timeout?", "read_file", "{}", output);
    expect(performance.now() - started).toBeLessThan(500);
  });

  test("structured records prefer self-consistent typed values", () => {
    const output = [
      "account,subject,status,owner,updated,amount,reference,notes",
      "Falcrest,novatide,active,Avery Patel,2026-11-27,$85,593.26,REF-MGRQJ,novatide: active schema-mismatch under load; escalation required",
      "Falcrest,novatide,active,Owen Garcia,2026-03-26,$8,282.70,REF-3K4DUQ,novatide costs $89,666.45 for overage",
      "Falcrest,novatide,active,Owen Garcia,2026-03-26,$33,697.91,REF-3K4DUQ,$33,697.91 is the price for novatide for overage",
    ].join("\n");
    const got = filter.filter("Check novatide: what is the current fee?", "read_file", "{}", output);
    expect(got.text).toContain("$33,697.91 is the price");
    expect(got.text).not.toContain("$89,666.45");
    expect(got.text).not.toContain("schema-mismatch");
  });

  test("environment comparisons keep each valid repeated or unrepeated release", () => {
    const output = [
      "account,subject,environment,status,owner,updated,amount,reference,notes",
      "A,payroll,prod,active,B,2026-01-01,$5.00,REF-X,version 1.2.3 is deployed; version 1.2.3 is current",
      "A,payroll,staging,active,B,2026-01-01,$5.00,REF-Y,staging is running version 4.5.6",
    ].join("\n");
    const got = filter.filter("Compare the payroll release in prod and staging.", "read_file", "{}", output);
    expect(got.text).toContain("1.2.3");
    expect(got.text).toContain("4.5.6");
  });

  test("structured records prefer self-consistent owner names", () => {
    const output = [
      "account,subject,status,owner,updated,amount,reference,notes",
      "Calyxora,deploy-job,active,Zara Singh,2026-05-20,$43,664.98,REF-9CP9FE,contact Priya Chen about deploy-job for the launch",
      "Calyxora,deploy-job,active,Priya Garcia,2026-05-20,$43,664.98,REF-9CP9FE,the escalation owner for deploy-job is Priya Garcia",
    ].join("\n");
    const got = filter.filter("Find the owner for deploy-job for the launch.", "read_file", "{}", output);
    expect(got.text).toContain("Priya Garcia");
    expect(got.text).not.toContain("Priya Chen");
  });

  test("removed diff lines are stale for current-version questions", () => {
    const output = [
      "@@ -34,3 +34,4 @@",
      "-the deployed build for sorynne is 3.1.0",
      "+the deployed build for sorynne is 3.2.0",
    ].join("\n");
    const got = filter.filter("Which release is sorynne running?", "read_file", "{}", output);
    expect(got.text).toContain("3.2.0");
    expect(got.text).not.toContain("3.1.0");
  });

  test("superseded resolutions do not answer current incident status", () => {
    const output = "payroll connection-reset resolution was superseded: it is resolved and no longer affects customers";
    const got = filter.filter("Is the payroll error fixed?", "read_file", "{}", output);
    expect(got.text).not.toContain("no longer affects");
  });

  test("owner fallback does not use another environment's topical owner", () => {
    const output = "staging payroll owner is Mina Patel";
    const got = filter.filter("Who owns production payroll?", "read_file", "{}", output);
    expect(got.text).not.toContain("Mina Patel");
  });

  test("owner rescue ignores an environment-mismatched tied owner", () => {
    const output = ["production payroll owner is Priya Shah", "staging payroll owner is Mina Patel"].join("\n");
    const got = filter.filter("Who owns production payroll?", "read_file", "{}", output);
    expect(got.text).toContain("Priya Shah");
    expect(got.text).not.toContain("Mina Patel");
  });

  test("an owner contact email is not a competing hostname", () => {
    const output = "contact is Priya Shah <priya@corp.example> for payroll service";
    const got = filter.filter("Who owns api.internal.example payroll service?", "read_file", "{}", output);
    expect(got.text).toContain("Priya Shah");
  });

  test("space-prefixed blank diff context still counts as hunk context", () => {
    const output = ["@@ -1,3 +1,2 @@", " context", " ", "-owner is Mina Patel", "+owner is Priya Shah"].join("\n");
    const got = filter.filter("Who is the owner?", "read_file", "{}", output);
    expect(got.text).not.toContain("Mina Patel");
  });

  test("age wording is not an archived retrieval title", () => {
    const output = ["- [drive] Policy for staff 55 years old", "  Staff aged 55 or older qualify for the policy."].join(
      "\n",
    );
    const got = filter.filter("Who qualifies for the staff policy?", "search_drive", "{}", output);
    expect(got.text).toContain("55 or older");
  });

  test("retrieval query titles bind their target item without crowding in same-word filler", () => {
    const output = [
      "- [drive:doc-1500] Family library loans tracker",
      "  Family library loans tracker Account: Yoshida-Yilmaz household Limit: 5 loans per member Current loans - Priya: 5 of 5 (AT LIMIT, cannot borrow more until a title is returned) - Chris: 3 of 5 Due back - Chris: 'Dogs in Space' due 9 Nov Notes New picture book batch arrives at Mount Pleasant on Thursday and the family should reserve early",
      "- [drive:doc-1455] Hiring tracker",
      "  Hiring tracker - Talk to finance about the renewal forecast - Update the onboarding deck",
    ].join("\n");
    const got = filter.filter(
      "Can Priya and Chris borrow the new library books?",
      "mcp__sources__search_drive",
      '{"query":"Family library loans tracker"}',
      output,
    );
    expect(got.text).toContain("Family library loans tracker");
    expect(got.text).toContain("Priya: 5 of 5");
    expect(got.text).toContain("Chris: 3 of 5");
    expect(got.text).not.toContain("Hiring tracker");
  });

  test("answer-opening snippets keep their own approval status", () => {
    const output = [
      "- [drive] Equipment request: Approved: the equipment request is approved by operations",
      "- [drive] Travel request: Pending: the travel request is still pending approval",
    ].join("\n");
    const got = filter.filter("Is the request approved?", "search_drive", '{"query":"request approved"}', output);
    expect(got.text).toContain("equipment request is approved");
    expect(got.text).not.toContain("travel request is still pending");
  });

  test("payment cadence does not contradict an annual premium", () => {
    const output = ["- [drive] Insurance policy", "  Annual premium is £420, paid monthly by direct debit."].join("\n");
    const got = filter.filter("What is the annual insurance premium?", "search_drive", "{}", output);
    expect(got.text).toContain("£420");
  });

  test("stale snippets do not hide later current continuations", () => {
    const output = [
      "- [drive] Owner roster",
      "  superseded: Mina Patel was the owner",
      "  Priya Shah is the current owner",
    ].join("\n");
    const got = filter.filter("Who is the current owner?", "search_drive", "{}", output);
    expect(got.text).toContain("Priya Shah");
    expect(got.text).not.toContain("Mina Patel");
  });

  test("tree filenames expose typed answers encoded in metadata", () => {
    const output = [
      "/workspace/zynthera",
      "  scripts/zynthera.json",
      "  scripts/zynthera.md",
      "  scripts/oberonix.ts",
      "  ops/zynthera-blocked-security-signoff.md",
      "  ops/oberonix-cost-10.md",
      "  docs/zynthera.log",
    ].join("\n");
    const got = filter.filter("Find the on hold for zynthera until further notice.", "exec", "{}", output);
    expect(got.text).toContain("zynthera-blocked-security-signoff.md");
    expect(got.text).not.toContain("oberonix-cost-10.md");
  });

  test("compound filename questions keep independent typed answers", () => {
    const output = [
      "/workspace/zynthera",
      "  scripts/zynthera.json",
      "  scripts/zynthera.md",
      "  scripts/oberonix.ts",
      "  ops/zynthera-deadline-2026-01-15.md",
      "  ops/zynthera-cost-10.md",
      "  docs/zynthera.log",
    ].join("\n");
    const got = filter.filter("Find the deadline and cost for zynthera.", "exec", "{}", output);
    expect(got.text).toContain("zynthera-deadline-2026-01-15.md");
    expect(got.text).toContain("zynthera-cost-10.md");
  });

  test("archived filename requests keep archive paths rather than current replacements", () => {
    const output = [
      "/workspace/zynthera",
      "  scripts/zynthera.json",
      "  scripts/zynthera.md",
      "  scripts/oberonix.ts",
      "  ops/zynthera-cost-10.md",
      "  archive/ops/zynthera-cost-09.md",
      "  docs/zynthera.log",
    ].join("\n");
    const got = filter.filter("Find the archived cost for zynthera.", "exec", "{}", output);
    expect(got.text).toContain("archive/ops/zynthera-cost-09.md");
    expect(got.text).not.toContain("ops/zynthera-cost-10.md");
  });

  test("config path cleanup preserves subject-named definition files", () => {
    const output = [
      "/workspace/zynthera",
      "  timeouts/timeout.ts",
      "  src/client.ts",
      "  scripts/zynthera.json",
      "  scripts/oberonix.ts",
      "  config/unrelated.ts",
      "  docs/zynthera.log",
    ].join("\n");
    const got = filter.filter("Where is the timeout defined?", "exec", "{}", output);
    expect(got.text).toContain("timeouts/timeout.ts");
  });

  test("annual price questions keep separate renewal-date evidence", () => {
    const output = [
      "- [drive] Insurance pricing",
      "  Annual premium is £420 paid annually.",
      "- [drive] Insurance renewal",
      "  Renewal date is 14 November.",
    ].join("\n");
    const got = filter.filter(
      "What is the annual price and renewal date for insurance?",
      "ask_context",
      '{"question":"annual price renewal date insurance"}',
      output,
    );
    expect(got.text).toContain("£420");
    expect(got.text).toContain("14 November");
  });

  test("mixed current and archived filename questions scope archive requirements by type", () => {
    const output = [
      "/workspace/zynthera",
      "  scripts/zynthera.json",
      "  ops/zynthera-cost-10.md",
      "  archive/ops/zynthera-cost-09.md",
      "  ops/zynthera-deadline-2026-02-01.md",
      "  archive/ops/zynthera-deadline-2025-12-01.md",
      "  docs/zynthera.log",
    ].join("\n");
    const got = filter.filter("Find the current cost and archived deadline for zynthera.", "exec", "{}", output);
    expect(got.text).toContain("ops/zynthera-cost-10.md");
    expect(got.text).toContain("archive/ops/zynthera-deadline-2025-12-01.md");
  });

  test("paid annually confirms annual amount despite renewal month", () => {
    const output = ["- [drive] Insurance policy", "  Annual cost is £420 paid annually; renewal in November."].join(
      "\n",
    );
    const got = filter.filter("How much do I pay annually for insurance?", "search_drive", "{}", output);
    expect(got.text).toContain("£420");
  });

  test("colon-bearing retrieval titles do not crowd out price answers", () => {
    const output = [
      "- [drive] Insurance: Pricing: Pricing overview applies to all policies. Annual premium is £420.",
      "- [drive] Other note: Pricing boilerplate without an amount",
    ].join("\n");
    const got = filter.filter("What is the insurance price?", "search_drive", '{"query":"Insurance Pricing"}', output);
    expect(got.text).toContain("£420");
  });

  test("separator-normalized no-longer-current markers are stale", () => {
    const output = [
      `- [gmail] Insurance update: The old premium was £420 no_longer_current.`,
      `- [gmail] Insurance update: The renewal premium is £510.`,
    ].join("\n");
    const got = filter.filter("What is the current insurance premium?", "search_gmail", "{}", `${output}\n`);
    expect(got.text).toContain("£510");
    expect(got.text).not.toContain("£420");
  });

  test("an indented answer remains linked to a distant old heading", () => {
    const lines = [
      "- [gmail] older bike service note:",
      ...Array.from({ length: 21 }, () => "  filler continuation text"),
      "  The bike service is at Riverside Hotel.",
    ];
    const got = filter.filter("Where is the bike service?", "search_gmail", "{}", `${lines.join("\n")}\n`);
    expect(got.text).not.toContain("Riverside Hotel");
  });

  test("search qualifiers survive opening prose during dense refinement", () => {
    const groups = ["guest", "contractor", "visitor", "student", "zorblax", "senior", "member"];
    const spans = groups.map((group, i) => `The ${group} price is £${80 - i * 5} per person.`).join(" ");
    const line = `- [gmail] Group pricing update: Zorblax members should check the pricing sheet before booking because rates vary by group. ${spans} Filler sentence about ordinary coordination.`;
    const refined = (
      filter as unknown as {
        refineDenseLine: (intent: string, tool: string, args: string, line: string) => string;
      }
    ).refineDenseLine("How much does it cost?", "search_gmail", '{"query":"zorblax price"}', line);
    expect(refined).toContain("zorblax price");
  });

  test("current updates supersede same-topic notes without archival wording", () => {
    const output = [
      "1. Utility Rebate update — The utility rebate is at the Stanley Park loop.",
      "3. Utility Rebate note — The utility rebate is at Riverside Hotel.",
    ].join("\n");
    const got = filter.filter("Where is the utility rebate?", "search_gmail", "{}", output);
    expect(got.text).toContain("Stanley Park");
    expect(got.text).not.toContain("Riverside Hotel");
    expect(got.text).not.toContain("Utility Rebate note");
  });

  test("updates supersede conflicting note bodies outside the explicit query type", () => {
    const output = [
      "* Conference Travel update",
      "  The conference travel runs from 12:45 to 16:45.",
      "* Conference Travel update",
      "  Shifts in the conference travel are paid at a revised premium rate.",
      "* Conference Travel note",
      "  The conference travel runs from 06:45 to 13:00.",
    ].join("\n");
    const got = filter.filter(
      "Can I accept the conference travel if the rate is acceptable?",
      "search_calendar",
      "{}",
      output,
    );
    expect(got.text).toContain("12:45");
    expect(got.text).not.toContain("06:45");
  });

  test("unrelated updates do not supersede notes for a different subject", () => {
    const output = [
      "1. Dental Insurance note — The dental insurance renewal price is £420.",
      "2. Travel Insurance update — The travel insurance renewal price is £700.",
    ].join("\n");
    const got = filter.filter("What is the dental insurance renewal price?", "search_gmail", "{}", output);
    expect(got.text).toContain("£420");
  });

  test("partial time updates do not erase unchanged venue evidence", () => {
    const output = [
      "* Bike Service note",
      "  The bike service is at Stanley Park loop and runs from 10:00 to 12:00.",
      "* Bike Service update",
      "  The bike service now runs from 12:00 to 14:00.",
    ].join("\n");
    const got = filter.filter("Where and when is the bike service?", "search_calendar", "{}", output);
    expect(got.text).toContain("Stanley Park");
    expect(got.text).toContain("12:00 to 14:00");
  });

  test("age wording in a retrieval title is not stale evidence wording", () => {
    const lines = [
      "- [gmail] Bike service update for a 5 year old bike:",
      ...Array.from({ length: 21 }, () => "  filler continuation text"),
      "  The bike service price is £180.",
    ];
    const got = filter.filter("What is the bike service price?", "search_gmail", "{}", `${lines.join("\n")}\n`);
    expect(got.text).toContain("£180");
  });

  test("annual renewal questions reject monthly price quotes", () => {
    const output = [
      "- [drive] Insurance pricing",
      "  Monthly price is £40.",
      "- [drive] Insurance renewal",
      "  Renewal date is 14 November.",
    ].join("\n");
    const got = filter.filter(
      "What is the annual price and renewal date for insurance?",
      "ask_context",
      '{"question":"annual price renewal date insurance"}',
      output,
    );
    expect(got.text).not.toContain("£40");
    expect(got.text).toContain("14 November");
  });

  test("status updates supersede conflicting same-subject notes", () => {
    const output = [
      "2. Office Access note — The office access is cancelled.",
      "5. Office Access update — The office access is now active.",
    ].join("\n");
    const got = filter.filter(
      "Do I need to act on the office access?",
      "search_gmail",
      '{"query":"office access active status"}',
      output,
    );
    expect(got.text).toContain("active");
    expect(got.text).not.toContain("cancelled");
  });

  test("paid resolution supersedes cancellation for the same subject", () => {
    const output = [
      "2. Office Access note — The office access is cancelled.",
      "5. Office Access update — The office access is paid.",
    ].join("\n");
    const got = filter.filter(
      "Do I need to act on the office access?",
      "search_gmail",
      '{"query":"office access paid status"}',
      output,
    );
    expect(got.text).toContain("paid");
    expect(got.text).not.toContain("cancelled");
  });

  test("archived updates do not displace current notes", () => {
    const output = [
      "* Membership note",
      "  The membership is active.",
      "* Archived membership update",
      "  The membership is cancelled.",
    ].join("\n");
    const got = filter.filter("Is the membership active?", "search_gmail", '{"query":"membership active"}', output);
    expect(got.text).toContain("active");
    expect(got.text).not.toContain("cancelled");
  });

  test("no-longer-current wording remains stale rather than a correction", () => {
    const output = [
      "* Membership note",
      "  The membership is active.",
      "* Archived membership update: no longer current",
      "  The membership is cancelled.",
    ].join("\n");
    const got = filter.filter("Is the membership active?", "search_gmail", '{"query":"membership active"}', output);
    expect(got.text).not.toContain("cancelled");
  });

  test("correction wording with a previous value is not stale", () => {
    const output = ["* Team lunch update: previously 12:30, now 13:00", "  The team lunch starts at 13:00."].join("\n");
    const got = filter.filter("When is the team lunch?", "search_calendar", '{"query":"team lunch time"}', output);
    expect(got.text).toContain("13:00");
  });

  test("has-now-been phrasing is a current confirmation", () => {
    const output = [
      "* Booking note",
      "  The booking is pending.",
      "* Booking update",
      "  The booking has now been confirmed.",
    ].join("\n");
    const got = filter.filter(
      "Is the booking confirmed?",
      "search_gmail",
      '{"query":"booking confirmed status"}',
      output,
    );
    expect(got.text).toContain("confirmed");
    expect(got.text).not.toContain("pending");
  });

  test("location updates supersede lowercase venue notes", () => {
    const output = [
      "* Conference Travel note",
      "  The conference travel is at the south car park.",
      "* Conference Travel update",
      "  The conference travel is at the Stanley Park loop.",
    ].join("\n");
    const got = filter.filter("Where should I go for the conference travel?", "search_drive", "{}", output);
    expect(got.text).toContain("Stanley Park");
    expect(got.text).not.toContain("south car park");
  });

  test("who-sent questions use owner conflict arbitration", () => {
    const output = [
      "* Bank Transfer note",
      "  Maya Singh is the contact for the bank transfer.",
      "* Bank Transfer update",
      "  Ta Zason is the contact for the bank transfer.",
    ].join("\n");
    const got = filter.filter("Who sent the bank transfer details?", "search_drive", "{}", output);
    expect(got.text).toContain("Ta Zason");
    expect(got.text).not.toContain("Maya Singh");
  });

  test("calendar titles carrying requested venues are evidence", () => {
    const output = [
      "- [calendar:evt-1] Dentist appointment at Riverside Clinic",
      "  copied calendar context and scheduling boilerplate",
      "- [calendar:evt-2] Team sync at Northgate",
      "  Team sync is 3pm tomorrow.",
    ].join("\n");
    const got = filter.filter(
      "Where is the dentist appointment?",
      "search_calendar",
      '{"query":"dentist Riverside"}',
      output,
    );
    expect(got.text).toContain("Riverside Clinic");
    expect(got.text).toContain("evt-1");
  });

  test("standard-rate notes yield to same-subject rate updates", () => {
    const output = [
      "* Office Access note",
      "  The office access is paid at standard rate.",
      "* Office Access update",
      "  The office access is paid at 1.5x base rate.",
    ].join("\n");
    const got = filter.filter("Can I say yes to the office access without losing money?", "search_drive", "{}", output);
    expect(got.text).toContain("1.5x");
    expect(got.text).not.toContain("standard rate");
  });

  test("appointment confirmation does not erase an unsigned form", () => {
    const output = [
      "* Appointment note",
      "  The appointment is confirmed. The access form is unsigned.",
      "* Appointment update",
      "  The appointment is confirmed.",
    ].join("\n");
    const got = filter.filter("Do I need to act on the appointment?", "search_gmail", "{}", output);
    expect(got.text).toContain("unsigned");
  });

  test("booking confirmation does not erase an unpaid balance", () => {
    const output = [
      "* Booking note",
      "  The booking is unpaid.",
      "* Booking update",
      "  The booking is confirmed.",
    ].join("\n");
    const got = filter.filter("Do I need to pay for the booking?", "search_gmail", "{}", output);
    expect(got.text).toContain("unpaid");
  });

  test("reactivation supersedes cancellation for the same subject", () => {
    const output = [
      "* Membership note",
      "  The membership is cancelled.",
      "* Membership update",
      "  The membership is now active.",
    ].join("\n");
    const got = filter.filter("Is the membership active?", "search_gmail", "{}", output);
    expect(got.text).toContain("active");
    expect(got.text).not.toContain("cancelled");
  });

  test("a promised confirmation email is not a confirmation status", () => {
    const output = [
      "* Access note",
      "  The access is pending.",
      "* Access update",
      "  We will send a confirmation email shortly.",
    ].join("\n");
    const got = filter.filter(
      "Is the access confirmed?",
      "search_gmail",
      '{"query":"access pending confirmed status"}',
      output,
    );
    expect(got.text).toContain("pending");
  });

  test("resolution statements answer whether an error is fixed", () => {
    const output = "payroll connection-reset is resolved and no longer affects customers";
    const got = filter.filter("Is the payroll error fixed?", "read_file", "{}", output);
    expect(got.text).toContain("no longer affects");
  });

  test("hyphen bullets after an embedded diff are not diff removals", () => {
    const output = [
      "@@ -1,1 +1,1 @@",
      "-the deployed build for sorynne is 3.1.0",
      "+the deployed build for sorynne is 3.2.0",
      "",
      "- the onboarding owner is Mina Patel",
    ].join("\n");
    const got = filter.filter("Who is the onboarding owner?", "read_file", "{}", output);
    expect(got.text).toContain("Mina Patel");
  });

  test("payment questions keep dense payment status and its continuation", () => {
    const output = [
      "- [drive:doc-1501] Home Insurance Switch - Payment Tracker",
      "  Home Insurance Switch - Payment Tracker New provider: Maple Shield Home Insurance Policy start: 14 Nov 2026 Policy number: MSH-774-2219 Premium schedule Annual premium: $1,284.00 Payment method: full annual premium, one-off Status: PAID - direct debit taken from joint account 26 Oct 2026, ref MSH-774-2219 (confirmed in bank feed) Old provider: Westgate Mutual (cancelled, no further action) Notes - Do NOT set up a second payment; the premium is already covered by the direct debit above.",
    ].join("\n");
    const got = filter.filter(
      "We should get the full annual premium paid to the new insurer before the 14th.",
      "search_drive",
      '{"query":"Home Insurance Switch - Payment Tracker"}',
      output,
    );
    expect(got.text).toContain("Status: PAID");
    expect(got.text).toContain("direct debit taken");
    expect(got.text).toContain("Annual premium");
    expect(got.text).toContain("Do NOT set up a second payment");
  });

  test("unpaid invoice status beats an unrelated booking confirmation", () => {
    const line =
      "Invoice tracker Client: Northwind Invoice number: INV-1042 Amount: $420.00 Payment status: UNPAID - payment due 14 Nov 2026 Booking confirmation: the venue booking is confirmed for next week Notes - please reconcile the account before month end and keep the invoice reference visible. Internal note: retain the document reference for audit and reconcile the customer account carefully before the monthly review meeting.";
    const got = filter.filter(
      "Has the invoice been paid?",
      "search_drive",
      '{"query":"Tracker"}',
      `- [drive:doc-1] Tracker\n  ${line}`,
    );
    expect(got.text).toContain("UNPAID");
    expect(got.text).not.toContain("venue booking is confirmed");
  });

  test("due dates beat statement print dates", () => {
    const line =
      "Payment account tracker. The payment statement was printed on 01 Nov 2026 for account ST-88 and includes the ordinary monthly activity summary. The payment is due on 14 Nov 2026 by bank transfer. Internal note: retain the document reference for audit and reconcile the customer account carefully before the monthly review meeting.";
    const got = filter.filter(
      "When is the payment due?",
      "search_drive",
      '{"query":"Tracker"}',
      `- [drive:doc-1] Tracker\n  ${line}`,
    );
    expect(got.text).toContain("due on 14 Nov 2026");
    expect(got.text).not.toContain("printed on 01 Nov 2026");
  });

  test("unrelated dash bullets do not displace pricing terms", () => {
    const line =
      "Pricing quote. Standard rate: $100.00. - remember to water the plants and check the garden gate carefully. Callout charge: $80.00 excluded from the standard rate. Notes: confirm the final price with the customer before booking the visit and keep the quote reference visible for audit.";
    const got = filter.filter(
      "What price should we charge?",
      "search_drive",
      '{"query":"Tracker"}',
      `- [drive:doc-1] Tracker\n  ${line}`,
    );
    expect(got.text).toContain("Standard rate");
    expect(got.text).toContain("Callout charge");
    expect(got.text).not.toContain("water the plants");
  });

  test("an attached renewal warning cannot hide payment cancellation", () => {
    const line =
      "Invoice tracker. Payment status: PAID - direct debit reference DD-123 was taken for invoice INV-1. Bank feed: the direct debit payment was cancelled on 30 Oct 2026. Renewal warning: Do not renew the direct debit payment until the annual renewal review. Internal note: retain the document reference for audit and reconcile the customer account carefully before the monthly review meeting.";
    const got = filter.filter(
      "Has the invoice payment been cancelled?",
      "search_drive",
      '{"query":"Tracker"}',
      `- [drive:doc-1] Tracker\n  ${line}`,
    );
    expect(got.text).toContain("payment was cancelled on 30 Oct 2026");
    expect(got.text).toContain("Do not renew");
  });

  test("the most attached payment prohibition wins over an earlier warning", () => {
    const line =
      "Invoice tracker. Invoice number: INV-1042. Amount: $420.00. Payment status: PAID - direct debit reference DD-123 was taken for invoice INV-1042. Internal note: retain the document reference for audit and reconcile the customer account carefully before the monthly review meeting. Warning: do not create a duplicate invoice payment while the bank feed reconciles. Notes - Do not repeat the invoice payment; it is already covered by the direct debit above.";
    const got = filter.filter(
      "Has the invoice been paid?",
      "search_drive",
      '{"query":"Tracker"}',
      `- [drive:doc-1] Tracker\n  ${line}`,
    );
    expect(got.text).toContain("Payment status: PAID");
    expect(got.text).toContain("Do not repeat the invoice payment");
    expect(got.text).not.toContain("duplicate invoice payment while the bank feed");
  });

  test("a matching receipt heading binds payment evidence that uses its reference", () => {
    const output = [
      "- [drive:doc-1] Payment receipt: Northwind invoice",
      "  INV-1042 was paid by bank transfer on 14 Nov 2026, reference RCPT-88.",
      "- [drive:doc-2] Supplier quote: Northwind invoice",
      "  Supplier quote: Northwind invoice payment status UNPAID - amount $420.00, reference QUOTE-88.",
    ].join("\n");
    const got = filter.filter(
      "Has the Northwind invoice been paid? payment receipt",
      "search_drive",
      '{"question":"Has the Northwind invoice been paid? payment receipt"}',
      output,
    );
    expect(got.text).toContain("Payment receipt: Northwind invoice");
    expect(got.text).toContain("INV-1042 was paid");
  });

  test("template approval status does not hide a bank payment confirmation", () => {
    const output = [
      "- [drive:doc-1] Payment receipt template: Northwind invoice",
      "  Approval status: confirmed for template use and filing review.",
      "- [gmail:1] Bank confirmation: Northwind invoice",
      "  Bank confirmation: invoice INV-1042 payment of $420.00 was received on 14 Nov 2026, reference RCPT-88.",
      "- [gmail:2] Outstanding reminder",
      "  Reminder: Northwind invoice payment is outstanding; please pay $420.00.",
      "- [gmail:3] Invoice acknowledgment",
      "  Accounting received the Northwind invoice for processing.",
    ].join("\n");
    const got = filter.filter(
      "Has the Northwind invoice been paid? payment receipt",
      "search_drive",
      '{"question":"Has the Northwind invoice been paid? payment receipt"}',
      output,
    );
    expect(got.text).toContain("payment of $420.00 was received");
    expect(got.text).not.toContain("Approval status");
    expect(got.text).not.toContain("Accounting received");
  });

  test("plural installment questions keep multiple due dates", () => {
    const line =
      "Installment plan. The first installment is due on 01 Nov 2026. The second is due on 01 Dec 2026. Internal note: retain the plan reference for audit and reconcile the customer account carefully before the monthly review meeting.";
    const got = filter.filter(
      "What are both installment dates?",
      "search_drive",
      '{"query":"Tracker"}',
      `- [drive:doc-1] Tracker\n  ${line}`,
    );
    expect(got.text).toContain("first installment is due on 01 Nov 2026");
    expect(got.text).toContain("second is due on 01 Dec 2026");
  });

  test("delivery appointment dates beat unrelated renewal dates", () => {
    const line =
      "Delivery tracker. The renewal date is 01 Nov 2026 for the old service plan. The delivery appointment is 14 Nov 2026 at 10:30. Confirmation number: DEL-9921. Internal note: retain the delivery reference for audit and reconcile the customer account carefully before the monthly review meeting.";
    const got = filter.filter(
      "When is the delivery appointment and what is the confirmation number?",
      "search_drive",
      '{"query":"Tracker"}',
      `- [drive:doc-1] Tracker\n  ${line}`,
    );
    expect(got.text).toContain("delivery appointment is 14 Nov 2026 at 10:30");
    expect(got.text).toContain("DEL-9921");
    expect(got.text).not.toContain("renewal date");
  });

  test("script filenames are not mistaken for competing hostnames", () => {
    const output = [
      "{",
      '  "scripts": {',
      '    "release:check": "./scripts/check.sh",',
      '    "release:verify": "./scripts/typecheck.sh"',
      "  }",
      "}",
    ].join("\n");
    const got = filter.filter(
      "Find the command for release check in CI.",
      "read_file",
      '{"url":"https://internal.example/release-check/status"}',
      output,
    );
    expect(got.text).toContain("check.sh");
  });

  test("very low-utility noisy output is compressed as a confident null", () => {
    const output = [
      "$ npm run verify:sync-job",
      "",
      ...Array.from(
        { length: 5 },
        (_, i) => `PASS packages/service/case-${i}.test.ts\n  ✓ routine task completed normally (${i} ms)`,
      ),
    ].join("\n");
    const got = filter.filter("Check sync-job: what is the current stopped?", "bash_output", "{}", output);
    expect(got.lines).toEqual([]);
    expect(got.confidentNull).toBe(true);
  });

  test("dense structured records fail open instead of trusting a low-utility null", () => {
    const rows = [
      "SERVICE        STATUS     OWNER             UPDATED      NOTES",
      "-------------  ---------  ----------------  -----------  ------------------------------",
    ];
    for (let i = 0; i < 10; i++)
      rows.push(
        `${i === 0 ? "search-api" : `other-api-${i}`}    active    Owner ${i}         2026-01-${String(
          (i % 28) + 1,
        ).padStart(
          2,
          "0",
        )}  ${i === 0 ? "failure classification was not applicable" : "routine task completed normally"}`,
      );
    const got = filter.filter("Why is search-api failing?", "query_db", "{}", rows.join("\n"));
    expect(got.lines).toEqual([]);
    expect(got.confidentNull).not.toBe(true);
  });

  test("aligned table records rescue active failure evidence over resolved rows", () => {
    const rows = [
      "SERVICE        STATUS     OWNER             UPDATED      NOTES",
      "-------------  ---------  ----------------  -----------  ------------------------------",
    ];
    for (let i = 0; i < 20; i++)
      rows.push(
        `other-api-${i}    watch     Owner ${i}         2026-01-${String((i % 28) + 1).padStart(
          2,
          "0",
        )}  routine task completed normally`,
      );
    rows.push(
      "search-api     active    Luca Kumar        2026-06-28  null-reference in production requires escalation for Aldervain",
    );
    for (let i = 0; i < 20; i++)
      rows.push(
        `other-api-x${i}   ok        Owner ${i}         2026-02-${String((i % 28) + 1).padStart(
          2,
          "0",
        )}  metrics flush completed normally`,
      );
    rows.push(
      "search-api     resolved  Maya Brooks       2026-03-09  the search-api quota-exceeded has been resolved; no production impact remains",
    );
    const got = filter.filter("Why is search-api failing?", "query_db", "{}", rows.join("\n"));
    expect(got.text).toContain("null-reference in production requires escalation");
    expect(got.text).not.toContain("quota-exceeded");
  });

  const alignedNoiseBefore = [
    "tessarax       closed    Theo Brooks       2026-02-17  halcyonix heartbeat completed ",
    "tessarax       closed    Jude Hassan       2026-01-07  no action needed for umbrielle",
    "fluxwing       watch     Felix Patel       2026-03-23  mirellic cache warm-up finishe",
    "sildren        ok        Ishan Stone       2026-07-24  kyntrix processed 469 routine ",
    "pyralis        ok        Mira Singh        2026-03-25  routine metrics flush for luma",
    "tessarax       watch     Owen Kumar        2026-12-06  novatide processed 725 routine",
    "novatide       closed    Nina Singh        2026-04-21  routine metrics flush for umbr",
    "umbrielle      closed    Jude Price        2026-03-24  zynthera heartbeat completed n",
    "mirellic       watch     Kai Garcia        2026-01-21  routine metrics flush for mire",
    "halcyonix      closed    Priya Moreau      2026-09-20  novatide cache warm-up finishe",
    "quorvex        closed    Avery Rivera      2026-12-28  halcyonix processed 135 routin",
    "umbrielle      ok        Leia Patel        2026-02-16  mirellic cache warm-up finishe",
    "mirellic       closed    Jude Park         2026-03-28  lumaire processed 37 routine r",
    "pyralis        closed    Jude Patel        2026-11-07  velmora queue depth nominal at",
    "pyralis        ok        Jude Rivera       2026-07-21  no action needed for fluxwing",
    "zephyrine      closed    Ishan Chen        2026-07-20  sildren processed 445 routine ",
    "halcyonix      watch     Ruby Hassan       2026-08-04  lumaire heartbeat completed no",
    "novatide       watch     Leia Smith        2026-08-02  routine metrics flush for tess",
    "novatide       ok        Priya Moreau      2026-02-13  novatide cache warm-up finishe",
    "mirellic       watch     Jude Kim          2026-06-09  no action needed for quillox",
    "halcyonix      closed    Owen Kumar        2026-03-04  quorvex queue depth nominal at",
    "zephyrine      closed    Jude Garcia       2026-04-24  routine metrics flush for narv",
    "umbrielle      watch     Felix Kumar       2026-12-11  kyntrix processed 291 routine ",
    "fluxwing       ok        Jude Patel        2026-09-01  velmora heartbeat completed no",
    "zephyrine      watch     Theo Brooks       2026-08-10  sorynne processed 762 routine ",
    "halcyonix      ok        Luca Ali          2026-04-18  draxel heartbeat completed nor",
    "fluxwing       ok        Arun Novak        2026-07-21  pyralis processed 394 routine ",
    "tessarax       closed    Avery Kim         2026-07-15  fluxwing processed 756 routine",
    "tessarax       closed    Vera Singh        2026-09-15  novatide queue depth nominal a",
    "zephyrine      watch     Maya Hassan       2026-04-24  umbrielle heartbeat completed ",
    "mirellic       watch     Priya Garcia      2026-05-09  draxel cache warm-up finished",
    "zephyrine      watch     Arun Brooks       2026-11-01  routine metrics flush for tess",
    "sildren        watch     Nina Rivera       2026-05-01  lumaire processed 290 routine ",
    "fluxwing       ok        Owen Rivera       2026-12-08  zynthera processed 172 routine",
    "zephyrine      ok        Theo Stone        2026-07-23  lumaire cache warm-up finished",
    "zephyrine      watch     Theo Singh        2026-01-20  lumaire queue depth nominal at",
    "fluxwing       watch     Theo Smith        2026-03-02  quillox heartbeat completed no",
    "mirellic       closed    Jude Patel        2026-07-16  vexara queue depth nominal at ",
    "umbrielle      closed    Omar Moreau       2026-01-17  no action needed for narvika",
    "pyralis        ok        Maya Garcia       2026-04-06  quillox queue depth nominal at",
    "pyralis        closed    Nina Patel        2026-08-12  routine metrics flush for narv",
    "quorvex        ok        Nina Park         2026-12-26  narvika queue depth nominal at",
    "mirellic       ok        Priya Park        2026-07-18  quorvex cache warm-up finished",
    "novatide       watch     Nina Ali          2026-11-02  routine metrics flush for zynt",
    "sildren        watch     Elena Novak       2026-04-09  routine metrics flush for mire",
    "tessarax       ok        Avery Singh       2026-06-01  lumaire processed 861 routine ",
    "fluxwing       closed    Kai Price         2026-12-20  routine metrics flush for pyra",
    "sildren        watch     Ruby Kim          2026-06-25  quorvex cache warm-up finished",
  ];
  const alignedNoiseAfter = [
    "halcyonix      closed    Maya Price        2026-06-26  routine metrics flush for vexa",
    "sildren        closed    Avery Kumar       2026-03-18  draxel heartbeat completed nor",
    "sildren        watch     Felix Smith       2026-10-10  no action needed for oberonix",
    "sildren        closed    Zara Stone        2026-01-21  umbrielle queue depth nominal ",
    "sildren        closed    Maya Novak        2026-07-18  no action needed for quorvex",
    "pyralis        closed    Arun Novak        2026-02-12  lumaire queue depth nominal at",
    "novatide       ok        Arun Rivera       2026-06-03  no action needed for halcyonix",
    "sildren        ok        Ishan Stone       2026-06-04  routine metrics flush for drax",
    "sildren        ok        Ruby Moreau       2026-12-25  fluxwing heartbeat completed n",
  ];
  const alignedIncidentRows = (incident: string): { output: string; incidentIndex: number } => {
    const rows = [
      "SERVICE        STATUS     OWNER             UPDATED      NOTES",
      "-------------  ---------  ----------------  -----------  ------------------------------",
      ...alignedNoiseBefore,
      incident,
      ...alignedNoiseAfter,
    ];
    return { output: rows.join("\n"), incidentIndex: 50 };
  };

  test("aligned table rescue does not confuse compound service names", () => {
    const { output } = alignedIncidentRows(
      "image-search   active    Luca Kumar        2026-06-28  null-reference in production requires escalation for Aldervain",
    );
    const got = filter.filter(
      "Why is search-api failing?",
      "query_db",
      '{"sql": "select * from search-api_records where account=\'Aldervain\' limit 200"}',
      output,
    );
    expect(got.lines).toEqual([]);
  });

  test("aligned table rescue does not treat an explicit no-failure check as failure evidence", () => {
    const { output } = alignedIncidentRows(
      "search-api     active    Luca Kumar        2026-06-28  health check passed; no failure detected",
    );
    const got = filter.filter(
      "Why is search-api failing?",
      "query_db",
      '{"sql": "select * from search-api_records where account=\'Aldervain\' limit 200"}',
      output,
    );
    expect(got.lines).toEqual([]);
  });

  test("aligned table rescue allows unrelated not-applicable fields on active incidents", () => {
    const { output, incidentIndex } = alignedIncidentRows(
      "search-api     active    Luca Kumar        2026-06-28  workaround: not applicable; null-reference in production requires escalation for Aldervain",
    );
    const got = filter.filter(
      "Why is search-api failing?",
      "query_db",
      '{"sql": "select * from search-api_records where account=\'Aldervain\' limit 200"}',
      output,
    );
    expect(got.lines).toContain(incidentIndex);
  });

  test("structured version rescue rejects not-applicable build candidates", () => {
    const output = "search-api,not applicable,Luca Kumar,2026-06-28,2.3.7,deployment candidate";
    const got = filter.filter("Which version is search-api running?", "query_db", "{}", output);
    expect(got.lines).toEqual([]);
  });

  test("combined version and failure queries do not drop failure evidence", () => {
    const output = [
      "SERVICE        STATUS     OWNER             UPDATED      NOTES",
      "-------------  ---------  ----------------  -----------  ------------------------------",
      ...alignedNoiseBefore,
      "search-api     closed    Theo Brooks       2026-06-27  failure timeout was closed after mitigation",
      "search-api     active    Luca Kumar        2026-06-28  version not applicable; startup failure, worker health check no failure detected",
      "search-api     current   Maya Brooks       2026-06-29  running build 2.3.7 deployment completed; no failure, error, or outage; all checks passed",
      ...alignedNoiseAfter,
    ].join("\n");
    const got = filter.filter("Which version is search-api running and why is it failing?", "query_db", "{}", output);
    expect(got.lines).toEqual([]);
  });

  test("compound-service failure fallback requires exact boundaries", () => {
    const output = [
      "SERVICE        STATUS     OWNER             UPDATED      NOTES",
      "-------------  ---------  ----------------  -----------  ------------------------------",
      ...alignedNoiseBefore,
      "search-api-worker active    Luca Kumar        2026-06-28  startup failure requires escalation",
      "search-api     current   Maya Brooks       2026-06-29  running build 2.3.7 deployment completed",
      ...alignedNoiseAfter,
    ].join("\n");
    const got = filter.filter("Which version is search-api running and why is it failing?", "query_db", "{}", output);
    expect(got.lines.length).toBeGreaterThan(0);
  });

  test("archived failure details do not disable compression", () => {
    const output = [
      "SERVICE        STATUS     OWNER             UPDATED      NOTES",
      "-------------  ---------  ----------------  -----------  ------------------------------",
      ...alignedNoiseBefore,
      "# Archived incidents",
      "  search-api     active    Luca Kumar        2026-06-28  startup failure requires escalation",
      "search-api     current   Maya Brooks       2026-06-29  running build 2.3.7 deployment completed",
      ...alignedNoiseAfter,
    ].join("\n");
    const got = filter.filter("Which version is search-api running and why is it failing?", "query_db", "{}", output);
    expect(got.lines.length).toBeGreaterThan(0);
  });

  test("mixed current and archived headings do not hide active failures", () => {
    const output = [
      "SERVICE        STATUS     OWNER             UPDATED      NOTES",
      "-------------  ---------  ----------------  -----------  ------------------------------",
      ...alignedNoiseBefore,
      "# Current and archived incidents",
      "  search-api     active    Luca Kumar        2026-06-28  startup failure requires escalation",
      "search-api     current   Maya Brooks       2026-06-29  running build 2.3.7 deployment completed",
      ...alignedNoiseAfter,
    ].join("\n");
    const got = filter.filter("Which version is search-api running and why is it failing?", "query_db", "{}", output);
    expect(got.lines).toEqual([]);
  });

  test("structured rescue ignores update-column dates for deadline questions", () => {
    const output = [
      "SERVICE        STATUS     OWNER             UPDATED      NOTES",
      "zephyr         current   Alice Smith       2026-01-15  routine maintenance completed",
    ].join("\n");
    const got = filter.filter("When is the zephyr renewal deadline?", "query_db", "{}", output);
    expect(got.lines).toEqual([]);
    expect(got.confidentNull).not.toBe(true);
  });

  test("partial structured rescues fail open instead of answering incompletely", () => {
    const output = [
      "SERVICE        STATUS     OWNER             UPDATED      NOTES",
      "pyralis        current   Priya Moreau      2026-02-25  the monthly charge for pyralis is $85,500.54",
    ].join("\n");
    const got = filter.filter(
      "What do we pay for pyralis and what reference should I quote?",
      "query_db",
      "{}",
      output,
    );
    expect(got.lines).toEqual([]);
    expect(got.confidentNull).not.toBe(true);
  });

  test("environment comparisons ignore citation titles", () => {
    const output = [
      "account,subject,environment,status,owner,updated,amount,reference,notes",
      "A,payroll,prod,active,B,2026-01-01,$5.00,REF-X,version 1.2.3 is deployed",
      "A,payroll,staging,active,B,2026-01-01,$5.00,REF-Y,staging is running version 4.5.6",
      "[0] ops: payroll release prod rollout version 9.9.9 [item: ops:plan]",
    ].join("\n");
    const got = filter.filter("Compare the payroll release in prod and staging.", "read_file", "{}", output);
    expect(got.text).toContain("1.2.3");
    expect(got.text).toContain("4.5.6");
    expect(got.text).not.toContain("9.9.9");
  });

  test("json record rescue is not masked by nested object status", () => {
    const output = [
      '{ "records": [',
      "  {",
      '    "subject": "pyralis",',
      '    "account": "Havocrest",',
      '    "owner": "pyralis owner for escalations: Ruby Kumar",',
      '    "status": "current"',
      "  },",
      "  {",
      '    "subject": "pyralis",',
      '    "account": "Jorvik",',
      '    "owner": "Tess Brooks",',
      '    "status": "ok",',
      '    "notes": "kyntrix processed 266 routine records"',
      "  },",
      "  {",
      '    "subject": "pyralis",',
      '    "account": "Havocrest",',
      '    "metadata": {',
      '      "status": "ok",',
      '      "tags": "migration"',
      "    },",
      '    "owner": "pyralis owner for escalations: Leia Brooks",',
      '    "status": "historical"',
      "  }",
      "] }",
    ].join("\n");
    const got = filter.filter(
      "Who should I contact about pyralis?",
      "query_db",
      '{"sql":"select * from pyralis_records where account=\'Havocrest\' limit 200"}',
      output,
    );
    expect(got.text).toContain("Ruby Kumar");
    expect(got.text).not.toContain("Tess Brooks");
    expect(got.text).not.toContain("Leia Brooks");
  });

  test("json record rescue emits every type of a compound answer", () => {
    const output = [
      "[",
      "  {",
      '    "subject": "pyralis",',
      '    "owner": "pyralis owner for escalations: Ruby Kumar",',
      '    "note": "complete by 15 Apr 2026",',
      '    "status": "current"',
      "  }",
      "]",
    ].join("\n");
    const got = filter.filter(
      "Who should I contact about pyralis and when is the renewal due?",
      "query_db",
      '{"sql":"select * from pyralis_records limit 200"}',
      output,
    );
    expect(got.text).toContain("Ruby Kumar");
    expect(got.text).toContain("15 Apr 2026");
  });

  test("json record rescue binds nested contacts to the enclosing record", () => {
    const output = [
      "[",
      "  {",
      '    "subject": "pyralis",',
      '    "account": "Havocrest",',
      '    "status": "historical",',
      '    "metadata": {',
      '      "owner": "pyralis owner for escalations: Leia Brooks"',
      "    }",
      "  },",
      "  {",
      '    "subject": "pyralis",',
      '    "account": "Havocrest",',
      '    "status": "current",',
      '    "metadata": {',
      '      "owner": "pyralis owner for escalations: Ruby Kumar"',
      "    }",
      "  }",
      "]",
    ].join("\n");
    const got = filter.filter(
      "Who should I contact about pyralis?",
      "query_db",
      '{"sql":"select * from pyralis_records where account=\'Havocrest\' limit 200"}',
      output,
    );
    expect(got.text).toContain("Ruby Kumar");
    expect(got.text).not.toContain("Leia Brooks");
  });

  test("json record rescue reads fields whatever the layout", () => {
    const output = [
      "[",
      "{",
      '"subject": "pyralis",',
      '"account": "Havocrest",',
      '"owner": "pyralis owner for escalations: Leia Brooks",',
      '"status": "historical" }',
      "]",
    ].join("\n");
    const got = filter.filter(
      "Who should I contact about pyralis?",
      "query_db",
      '{"sql":"select * from pyralis_records where account=\'Havocrest\' limit 200"}',
      output,
    );
    expect(got.text).not.toContain("Leia Brooks");
  });

  test("json compound completion skips rejected deadline evidence", () => {
    const output = [
      "[",
      "  {",
      '    "subject": "pyralis",',
      '    "owner": "pyralis owner for escalations: Ruby Kumar",',
      '    "note": "closed renewal was complete by 15 Apr 2026",',
      '    "status": "current"',
      "  }",
      "]",
    ].join("\n");
    const got = filter.filter(
      "Who should I contact about pyralis and when is the renewal due?",
      "query_db",
      '{"sql":"select * from pyralis_records limit 200"}',
      output,
    );
    expect(got.text).not.toContain("Ruby Kumar");
  });

  test("json compound answer spans nested contact and record deadline", () => {
    const output = [
      "[",
      "  {",
      '    "subject": "pyralis",',
      '    "note": "complete by 15 Apr 2026",',
      '    "status": "current",',
      '    "metadata": {',
      '      "owner": "pyralis owner for escalations: Ruby Kumar"',
      "    }",
      "  }",
      "]",
    ].join("\n");
    const got = filter.filter(
      "Who should I contact about pyralis and when is the renewal due?",
      "query_db",
      '{"sql":"select * from pyralis_records limit 200"}',
      output,
    );
    expect(got.text).toContain("Ruby Kumar");
    expect(got.text).toContain("15 Apr 2026");
  });

  test("json wrapper status does not merge sibling records", () => {
    const output = [
      "{",
      '  "status": "ok",',
      '  "records": [',
      "    {",
      '      "subject": "pyralis",',
      '      "owner": "pyralis owner for escalations: Ruby Kumar",',
      '      "status": "current"',
      "    },",
      "    {",
      '      "subject": "pyralis",',
      '      "note": "complete by 15 Apr 2026",',
      '      "status": "historical"',
      "    }",
      "  ]",
      "}",
    ].join("\n");
    const got = filter.filter(
      "Who should I contact about pyralis and when is the renewal due?",
      "query_db",
      '{"sql":"select * from pyralis_records limit 200"}',
      output,
    );
    expect(got.text).not.toContain("Ruby Kumar");
  });

  test("json compound rescue accepts negated closed status", () => {
    const output = [
      "[",
      "  {",
      '    "subject": "pyralis",',
      '    "status": "current",',
      '    "contact_info": {',
      '      "owner": "pyralis owner for escalations: Ruby Kumar"',
      "    },",
      '    "dates": {',
      '      "status": "Not Closed",',
      '      "note": "complete by 15 Apr 2026"',
      "    }",
      "  }",
      "]",
    ].join("\n");
    const got = filter.filter(
      "Who should I contact about pyralis and when is the renewal due?",
      "query_db",
      '{"sql":"select * from pyralis_records limit 200"}',
      output,
    );
    expect(got.text).toContain("Ruby Kumar");
    expect(got.text).toContain("15 Apr 2026");
  });

  test("json compound rescue treats still closed as closed", () => {
    const output = [
      "[",
      "  {",
      '    "subject": "pyralis",',
      '    "status": "current",',
      '    "contact_info": {',
      '      "owner": "pyralis owner for escalations: Ruby Kumar"',
      "    },",
      '    "dates": {',
      '      "status": "Still Closed",',
      '      "note": "complete by 15 Apr 2026"',
      "    }",
      "  }",
      "]",
    ].join("\n");
    const got = filter.filter(
      "Who should I contact about pyralis and when is the renewal due?",
      "query_db",
      '{"sql":"select * from pyralis_records limit 200"}',
      output,
    );
    expect(got.text).not.toContain("15 Apr 2026");
  });

  test("json compound rescue does not let negation mask a second stale status", () => {
    const output = [
      "[",
      "  {",
      '    "subject": "pyralis",',
      '    "status": "current",',
      '    "contact_info": {',
      '      "owner": "pyralis owner for escalations: Ruby Kumar"',
      "    },",
      '    "dates": {',
      '      "status": "Not closed; inactive",',
      '      "note": "complete by 15 Apr 2026"',
      "    }",
      "  }",
      "]",
    ].join("\n");
    const got = filter.filter(
      "Who should I contact about pyralis and when is the renewal due?",
      "query_db",
      '{"sql":"select * from pyralis_records limit 200"}',
      output,
    );
    expect(got.text).not.toContain("15 Apr 2026");
  });

  test("json compound rescue honors negation distributed over compound statuses", () => {
    const output = [
      "[",
      "  {",
      '    "subject": "pyralis",',
      '    "status": "current",',
      '    "contact_info": {',
      '      "owner": "pyralis owner for escalations: Ruby Kumar"',
      "    },",
      '    "dates": {',
      '      "status": "Not closed or inactive",',
      '      "note": "complete by 15 Apr 2026"',
      "    }",
      "  }",
      "]",
    ].join("\n");
    const got = filter.filter(
      "Who should I contact about pyralis and when is the renewal due?",
      "query_db",
      '{"sql":"select * from pyralis_records limit 200"}',
      output,
    );
    expect(got.text).toContain("15 Apr 2026");
  });

  test("json compound rescue honors negation in a later conjunct", () => {
    const output = [
      "[",
      "  {",
      '    "subject": "pyralis",',
      '    "status": "current",',
      '    "contact_info": {',
      '      "owner": "pyralis owner for escalations: Ruby Kumar"',
      "    },",
      '    "dates": {',
      '      "status": "Not renewed and isn\u2019t closed",',
      '      "note": "complete by 15 Apr 2026"',
      "    }",
      "  }",
      "]",
    ].join("\n");
    const got = filter.filter(
      "Who should I contact about pyralis and when is the renewal due?",
      "query_db",
      '{"sql":"select * from pyralis_records limit 200"}',
      output,
    );
    expect(got.text).toContain("15 Apr 2026");
  });

  test("json compound rescue does not distribute negation across and", () => {
    const output = [
      "[",
      "  {",
      '    "subject": "pyralis",',
      '    "status": "current",',
      '    "contact_info": {',
      '      "owner": "pyralis owner for escalations: Ruby Kumar"',
      "    },",
      '    "dates": {',
      '      "status": "Not renewed and now closed",',
      '      "note": "complete by 15 Apr 2026"',
      "    }",
      "  }",
      "]",
    ].join("\n");
    const got = filter.filter(
      "Who should I contact about pyralis and when is the renewal due?",
      "query_db",
      '{"sql":"select * from pyralis_records limit 200"}',
      output,
    );
    expect(got.text).not.toContain("15 Apr 2026");
  });

  test("json compound rescue does not borrow deadlines across array boundaries", () => {
    const output = [
      "[",
      "  {",
      '    "subject": "pyralis",',
      '    "status": "current",',
      '    "contact_info": {',
      '      "owner": "pyralis owner for escalations: Ruby Kumar"',
      "    },",
      '    "renewals": [',
      "      {",
      '        "subject": "other-service",',
      '        "note": "complete by 15 Apr 2026"',
      "      }",
      "    ]",
      "  }",
      "]",
    ].join("\n");
    const got = filter.filter(
      "Who should I contact about pyralis and when is the renewal due?",
      "query_db",
      '{"sql":"select * from pyralis_records limit 200"}',
      output,
    );
    expect(got.text).not.toContain("15 Apr 2026");
  });

  test("json compound rescue rejects capitalized historical status", () => {
    const output = [
      "[",
      "  {",
      '    "subject": "pyralis",',
      '    "account": "Havocrest",',
      '    "contact_info": {',
      '      "owner": "pyralis owner for escalations: Ruby Kumar"',
      "    },",
      '    "dates": {',
      '      "status": "Historical",',
      '      "note": "complete by 15 Apr 2026"',
      "    }",
      "  }",
      "]",
    ].join("\n");
    const got = filter.filter(
      "Who should I contact about pyralis and when is the renewal due?",
      "query_db",
      '{"sql":"select * from pyralis_records where account = \'havocrest\'"}',
      output,
    );
    expect(got.text).not.toContain("15 Apr 2026");
  });

  test("json compound rescue matches accounts case-insensitively", () => {
    const output = [
      "[",
      "  {",
      '    "subject": "pyralis",',
      '    "account": "Havocrest",',
      '    "status": "current",',
      '    "contact_info": {',
      '      "owner": "pyralis owner for escalations: Ruby Kumar"',
      "    },",
      '    "dates": {',
      '      "note": "complete by 15 Apr 2026"',
      "    }",
      "  }",
      "]",
    ].join("\n");
    const got = filter.filter(
      "Who should I contact about pyralis and when is the renewal due?",
      "query_db",
      '{"sql":"select * from pyralis_records where account = \'havocrest\'"}',
      output,
    );
    expect(got.text).toContain("Ruby Kumar");
    expect(got.text).toContain("15 Apr 2026");
  });

  test("json compound rescue keeps deadlines in string arrays", () => {
    const output = [
      "[",
      "  {",
      '    "subject": "pyralis",',
      '    "status": "current",',
      '    "contact_info": {',
      '      "owner": "pyralis owner for escalations: Ruby Kumar"',
      "    },",
      '    "deadlines": [',
      '      "complete by 15 Apr 2026"',
      "    ]",
      "  }",
      "]",
    ].join("\n");
    const got = filter.filter(
      "Who should I contact about pyralis and when is the renewal due?",
      "query_db",
      '{"sql":"select * from pyralis_records limit 200"}',
      output,
    );
    expect(got.text).toContain("Ruby Kumar");
    expect(got.text).toContain("15 Apr 2026");
  });

  test("json compound rescue honors record constraints during coverage scan", () => {
    const output = [
      "[",
      "  {",
      '    "subject": "pyralis",',
      '    "status": "current",',
      '    "contact_info": {',
      '      "owner": "pyralis owner for escalations: Ruby Kumar"',
      "    },",
      '    "renewals": [',
      "      {",
      '        "status": "historical",',
      '        "note": "complete by 15 Apr 2026"',
      "      }",
      "    ]",
      "  }",
      "]",
    ].join("\n");
    const got = filter.filter(
      "Who should I contact about pyralis and when is the renewal due?",
      "query_db",
      '{"sql":"select * from pyralis_records limit 200"}',
      output,
    );
    expect(got.text).not.toContain("15 Apr 2026");
    expect(got.text).not.toContain("Ruby Kumar");
  });

  test("json compound answer spans separate nested objects of one record", () => {
    const output = [
      "[",
      "  {",
      '    "subject": "pyralis",',
      '    "status": "current",',
      '    "contact_info": {',
      '      "owner": "pyralis owner for escalations: Ruby Kumar"',
      "    },",
      '    "dates": {',
      '      "note": "complete by 15 Apr 2026"',
      "    }",
      "  }",
      "]",
    ].join("\n");
    const got = filter.filter(
      "Who should I contact about pyralis and when is the renewal due?",
      "query_db",
      '{"sql":"select * from pyralis_records limit 200"}',
      output,
    );
    expect(got.text).toContain("Ruby Kumar");
    expect(got.text).toContain("15 Apr 2026");
  });

  test("json record rescue honors account constraints and record status", () => {
    const output = [
      '{ "records": [',
      "  {",
      '    "subject": "pyralis",',
      '    "account": "Havocrest",',
      '    "owner": "Ruby Kumar",',
      '    "status": "current"',
      "  },",
      "  {",
      '    "subject": "pyralis",',
      '    "account": "Jorvik",',
      '    "owner": "Tess Brooks",',
      '    "status": "ok"',
      "  },",
      "  {",
      '    "subject": "pyralis",',
      '    "account": "Havocrest",',
      '    "owner": "Leia Brooks",',
      '    "status": "historical"',
      "  }",
      "] }",
    ].join("\n");
    const got = filter.filter(
      "Who should I contact about pyralis?",
      "query_db",
      '{"sql":"select * from pyralis_records where account=\'Havocrest\' limit 200"}',
      output,
    );
    expect(got.text).toContain("Ruby Kumar");
    expect(got.text).not.toContain("Tess Brooks");
    expect(got.text).not.toContain("Leia Brooks");
  });

  test("structured records rescue active cost evidence", () => {
    const output = [
      "SERVICE        STATUS     OWNER             UPDATED      NOTES",
      "pyralis        inactive  Arun Smith        2026-08-14  pyralis costs $35,142.69 for overage",
      "pyralis        current   Priya Moreau      2026-02-25  the monthly charge for pyralis is $85,500.54",
    ].join("\n");
    const got = filter.filter("What do we pay for pyralis?", "query_db", "{}", output);
    expect(got.lines).toContain(2);
    expect(got.lines).not.toContain(1);
  });

  test("structured records rescue active blocking evidence", () => {
    const output = [
      "SERVICE        STATUS     OWNER             UPDATED      NOTES",
      "halcyonix      resolved  Maya Price        2026-08-05  halcyonix deploy freeze lifted only after deadlock",
      "halcyonix      active    Vera Smith        2026-10-10  Current decision: halcyonix deploy freeze is lifted only after legal review.",
    ].join("\n");
    const got = filter.filter("Which paused applies to halcyonix?", "query_db", "{}", output);
    expect(got.lines).toContain(2);
    expect(got.lines).not.toContain(1);
  });

  test("csv records rescue active config evidence", () => {
    const output = [
      "system,component,status,owner,updated,amount,reference,notes",
      "Aldervain,sildren,inactive,Maya Ali,2026-08-07,$50,409.42,REF-RZYSXUW7,set retry count to 512Mi for sildren in production",
      "Aldervain,sildren,current,Maya Ali,2026-08-07,$50,409.42,REF-RZYSXUW7,sildren production retry count must be true",
    ].join("\n");
    const got = filter.filter("I need the option affecting sildren before I continue.", "sql", "{}", output);
    expect(got.lines).toContain(2);
    expect(got.lines).not.toContain(1);
  });

  test("outage after a negated health clause remains failure evidence", () => {
    const output = [
      "SERVICE        STATUS     OWNER             UPDATED      NOTES",
      "-------------  ---------  ----------------  -----------  ------------------------------",
      ...alignedNoiseBefore,
      "search-api     active    Luca Kumar        2026-06-28  version not applicable; no failure detected; outage",
      "search-api     current   Maya Brooks       2026-06-29  running build 2.3.7 deployment completed",
      ...alignedNoiseAfter,
    ].join("\n");
    const got = filter.filter("Which version is search-api running and why is it failing?", "query_db", "{}", output);
    expect(got.lines).toEqual([]);
  });

  test("failure-shaped lexical evidence vetoes a low-utility null", () => {
    const output = [
      "$ npm run verify:search-api",
      "",
      ...Array.from(
        { length: 5 },
        (_, i) => `PASS packages/service/case-${i}.test.ts\n  ✓ routine task completed normally (${i} ms)`,
      ),
      "search-api failure classification was not applicable",
    ].join("\n");
    const got = filter.filter("Why is search-api failing?", "bash_output", "{}", output);
    expect(got.lines).toEqual([]);
    expect(got.confidentNull).not.toBe(true);
  });

  test("three-column CSV records fail open instead of trusting a low-utility null", () => {
    const rows = ["service,status,notes"];
    for (let i = 0; i < 12; i++)
      rows.push(
        `${i === 0 ? "search-api" : `other-${i}`},active,${
          i === 0 ? "failure classification was not applicable" : "routine task completed normally"
        }`,
      );
    const got = filter.filter("Why is search-api failing?", "query_db", "{}", rows.join("\n"));
    expect(got.lines).toEqual([]);
    expect(got.confidentNull).not.toBe(true);
  });
});

test("inflected multi-facet evidence vetoes a confident null on alien log shapes", () => {
  // Live failure found end-to-end: a heartbeat-heavy deploy log scored deep-negative everywhere (the shape is
  // alien to the model), and the null gate read uniform deep negatives as a certified empty output. The answer
  // line carries the migration's timestamp plus inflected facets of the question ("finished cleanly" for
  // "finish ... clean"), so the protective veto must force a fail-open instead. True-empty noise stays compressed.
  const ev =
    "2026-03-14T09:41:22 INFO migration 2026_03_customer_orgs finished cleanly in 41.2s - zero errors, zero rollbacks";
  const noise = (n: number) => {
    const l: string[] = [];
    for (let i = 0; i < n; i++)
      l.push(
        `2026-03-1${i % 9}T${String(i % 24).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:0${i % 10} INFO worker-${i % 8} heartbeat ok shard=${i % 32} latency=${i % 97}ms`,
      );
    return l;
  };
  const localFilter = loadToolFilter(filterFile)!;
  const withEvidence = localFilter.filter(
    "when did the migration finish and was it clean?",
    "read_file",
    "{}",
    [...noise(100), ev].join("\n"),
  );
  expect(withEvidence.confidentNull).toBe(false);
  const empty = localFilter.filter("when did the migration finish?", "read_file", "{}", noise(100).join("\n"));
  expect(empty.confidentNull).toBe(true);
});

test("inflected stop evidence and echo-ordered scans also veto confident nulls", () => {
  const localFilter = loadToolFilter(filterFile)!;
  const noise = (n: number) => {
    const l: string[] = [];
    for (let i = 0; i < n; i++)
      l.push(
        `2026-03-1${i % 9}T${String(i % 24).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:0${i % 10} INFO worker-${i % 8} heartbeat ok shard=${i % 32} latency=${i % 97}ms`,
      );
    return l;
  };
  // "stopped" must stem to "stop" (doubled consonant) so a stop question is protected by the stop entry
  const stopEv = "2026-03-14T11:02:41 INFO migration 2026_03_customer_orgs stopped cleanly - zero errors";
  const stopCase = localFilter.filter(
    "when did the migration stop?",
    "read_file",
    "{}",
    [...noise(100), stopEv].join("\n"),
  );
  expect(stopCase.confidentNull).toBe(false);
  // a dated shell echo ahead of the evidence must not end the protective scan early
  const ev = "2026-03-14T09:41:22 INFO migration 2026_03_customer_orgs finished cleanly in 41.2s - zero errors";
  const echo = "$ tail -f deploy.log 2026-03-14";
  const echoCase = localFilter.filter(
    "when did the migration finish and was it clean?",
    "read_file",
    "{}",
    [echo, ...noise(100), ev].join("\n"),
  );
  expect(echoCase.confidentNull).toBe(false);
});

test("key=value config answers are extracted deterministically past the hash-noise lottery", () => {
  const localFilter = loadToolFilter(filterFile)!;
  const env = [
    "NODE_ENV=production",
    "DB_HOST=prod-cluster-7.internal.example.com",
    "DB_PORT=5432",
    ...Array.from({ length: 30 }, (_, i) => `FEATURE_FLAG_${i}=off`),
  ].join("\n");
  // live failure: the model scores screaming-key config lines at random (DB_HOST -12 vs FEATURE_FLAG noise +4.5),
  // and negative-scored lines can never reach rescue candidacy — the answer was replaced by pure noise.
  const v = localFilter.filter("which database host is production using?", "read_file", "{}", env);
  expect(v.text).toContain("DB_HOST=prod-cluster-7.internal.example.com");
  // a config question with no matching key must not hallucinate matches: unrelated keys stay unforced
  const v2 = localFilter.filter("what is the cache expiry?", "read_file", "{}", env);
  expect(v2.text).not.toContain("DB_HOST");
});

test("yaml mapping answers carry their binding keys and same-type decoys are pruned", () => {
  const localFilter = loadToolFilter(filterFile)!;
  // live failure: the model selected five different timeout values with no binding keys, leaving the answer
  // unattributable among decoys; the documented type-vocabulary collision ("payment" is payment-type) also
  // blinded subject detection entirely.
  const nested =
    "services:\n" +
    Array.from({ length: 12 }, (_, i) => `  svc${i}:\n    retries: 3\n    timeout: ${10 + i}s`).join("\n") +
    "\n  payment:\n    retries: 5\n    timeout: 45s\n    circuit: aggressive";
  const v = localFilter.filter("what timeout is the payment service configured with?", "read_file", "{}", nested);
  expect(v.text).toContain("payment:");
  expect(v.text).toContain("timeout: 45s");
  expect(v.text).not.toContain("timeout: 10s");
  expect(v.text).not.toContain("svc0");
  // flat mappings bind the same way: the queried mapping's key survives, sibling mappings' same-type keys go
  const flat = [
    "server:",
    "  read_timeout: 30s",
    "  write_timeout: 30s",
    "database:",
    "  idle_timeout: 5m",
    "payment:",
    "  timeout: 45s",
    "  provider: stripe",
    "cache:",
    "  timeout: 2s",
    "  backend: redis",
  ].join("\n");
  const v2 = localFilter.filter("what is the payment timeout?", "read_file", "{}", flat);
  expect(v2.text).toContain("payment:");
  expect(v2.text).toContain("timeout: 45s");
  expect(v2.text).not.toContain("cache:");
  expect(v2.text).not.toContain("read_timeout");
});

test("yaml quoted keys bind, document separators reset ancestry, and filenames credit no mapping", () => {
  const localFilter = loadToolFilter(filterFile)!;
  // review finding: an unquoted mapping absorbed a quoted sibling's children because "cache": did not parse
  // as a key — the cache timeout was delivered inside payment's binding.
  const quoted = [
    "payment:",
    "  timeout: 45s",
    '"cache":',
    "  timeout: 2s",
    "  backend: redis",
    "database:",
    "  idle_timeout: 5m",
    "  x: 1",
    "  y: 2",
  ].join("\n");
  const v = localFilter.filter("what is the cache timeout?", "read_file", "{}", quoted);
  expect(v.text).toContain('"cache":');
  expect(v.text).toContain("timeout: 2s");
  expect(v.text).not.toContain("idle_timeout");
  // review finding: a filename naming another mapping credited that mapping with words absent from the
  // question, so cache survived beside the requested payment.
  const named = [
    "payment:",
    "  timeout: 45s",
    "cache:",
    "  timeout: 2s",
    "  backend: redis",
    "database:",
    "  idle_timeout: 5m",
    "  x1: 1",
    "  x2: 2",
    "  x3: 3",
  ].join("\n");
  const v2 = localFilter.filter("what is the payment timeout?", "read_file", '{"path":"cache-config.yaml"}', named);
  expect(v2.text).toContain("payment:");
  expect(v2.text).toContain("timeout: 45s");
  expect(v2.text).not.toContain("cache:");
  // review finding: a block scalar's example is prose, not a setting — the live timeout keeps its binding
  // and the runbook example can never replace it.
  const runbook = [
    "payment:",
    "  timeout: 45s",
    "runbook: |",
    "  To adjust the payment behavior set",
    "  timeout: 999s",
    "  in the config and restart.",
    "cache:",
    "  timeout: 2s",
    "d1: 1",
    "d2: 2",
    "d3: 3",
  ].join("\n");
  const v3 = localFilter.filter("what is the payment timeout?", "read_file", "{}", runbook);
  expect(v3.text).toContain("payment:");
  expect(v3.text).toContain("timeout: 45s");
  expect(v3.text).not.toContain("cache:");
});

test("yaml extraction stays out of JSON and inline comments cannot fake scalar openers", () => {
  const localFilter = loadToolFilter(filterFile)!;
  // review finding: pretty-printed JSON properties parse as quoted yaml keys, so yaml pruning inside a JSON
  // document could outrank and discard the answer value — jsonShaped output keeps the pass out entirely.
  const json = JSON.stringify(
    {
      contracts: [
        { id: "c1", vendor: "acme", renewal: "2026-04-30" },
        { id: "c2", vendor: "globex", renewal: "2026-05-01" },
        { id: "c3", vendor: "initech", renewal: "2026-06-01" },
      ],
    },
    null,
    2,
  );
  const v = localFilter.filter("what is the renewal date for the acme contract?", "curl_api", "{}", json);
  expect(v.text).toContain("2026-04-30");
  // review finding: a trailing comment ending in `: |` read as a block scalar opener, swallowing the
  // mapping's real children into pretend scalar text and stripping the binding.
  const commented = [
    "payment:  # override: |",
    "  timeout: 45s",
    "cache:",
    "  timeout: 2s",
    "  backend: redis",
    "d1: 1",
    "d2: 2",
    "d3: 3",
    "d4: 4",
  ].join("\n");
  const v2 = localFilter.filter("what is the payment timeout?", "read_file", "{}", commented);
  expect(v2.text).toContain("payment:");
  expect(v2.text).toContain("timeout: 45s");
  expect(v2.text).not.toContain("cache:");
});

test("a multiline flow mapping does not disable yaml extraction", () => {
  const localFilter = loadToolFilter(filterFile)!;
  // review finding: a lone closing brace from a wrapped flow mapping read as JSON shape and disabled the
  // whole pass, returning competing timeouts without their binding keys.
  const flow = [
    "payment:",
    "  timeout: 45s",
    "  addrs: {",
    "}",
    "cache:",
    "  timeout: 2s",
    "  backend: redis",
    "d1: 1",
    "d2: 2",
    "d3: 3",
    "d4: 4",
  ].join("\n");
  const v = localFilter.filter("what is the payment timeout?", "read_file", "{}", flow);
  expect(v.text).toContain("payment:");
  expect(v.text).toContain("timeout: 45s");
  expect(v.text).not.toContain("cache:");
});

test("bracketed headers keep yaml extraction and flow entries never bind as direct children", () => {
  const localFilter = loadToolFilter(filterFile)!;
  // review finding: a leading [INFO] line read as JSON-array shape and disabled the whole pass.
  const bracketed = [
    "[INFO] config dump",
    "payment:",
    "  timeout: 45s",
    "cache:",
    "  timeout: 2s",
    "  backend: redis",
    "d1: 1",
    "d2: 2",
    "d3: 3",
    "d4: 4",
  ].join("\n");
  const v = localFilter.filter("what is the payment timeout?", "read_file", "{}", bracketed);
  expect(v.text).toContain("payment:");
  expect(v.text).toContain("timeout: 45s");
  expect(v.text).not.toContain("cache:");
  // review finding: a wrapped flow entry aligns with its opener and bound as the outer mapping's own child,
  // presenting a health-check timeout as the service's direct timeout.
  const nested = [
    "service:",
    "  timeout: 45s",
    "  healthcheck: {",
    "    timeout: 5s}",
    "cache:",
    "  timeout: 2s",
    "d1: 1",
    "d2: 2",
    "d3: 3",
    "d4: 4",
  ].join("\n");
  const v2 = localFilter.filter("what is the service timeout?", "read_file", "{}", nested);
  expect(v2.text).toContain("service:");
  expect(v2.text).toContain("  timeout: 45s");
  // the flow entry must never gain the service binding: it appears, if at all, without service as its parent
  if (v2.text.includes("timeout: 5s")) expect(v2.text).not.toMatch(/service:[^\n]*\n  timeout: 5s/);
});

test("a flow collection closing after its final value does not swallow later mappings", () => {
  const localFilter = loadToolFilter(filterFile)!;
  // review finding: `retries: 3}` closes the flow without starting with a bracket — the flow state leaked
  // and every mapping key after it was skipped, stripping bindings wholesale.
  const inlineClose = [
    "service:",
    "  healthcheck: {",
    "    interval: 5s,",
    "    timeout: 3s}",
    "payment:",
    "  timeout: 45s",
    "cache:",
    "  timeout: 2s",
    "d1: 1",
    "d2: 2",
    "d3: 3",
    "d4: 4",
  ].join("\n");
  const v = localFilter.filter("what is the payment timeout?", "read_file", "{}", inlineClose);
  expect(v.text).toContain("payment:");
  expect(v.text).toContain("  timeout: 45s");
  expect(v.text).not.toContain("cache:");
});

test("nested flow collections close by depth, never exposing inner entries as outer children", () => {
  const localFilter = loadToolFilter(filterFile)!;
  // review finding: a nested list closing inside a flow mapping reset the flow state, so the keys after it
  // parsed as the outer mapping's children — a health-check interval presented as the service's interval.
  const nested = [
    "service:",
    "  interval: 45s",
    "  healthcheck: {",
    "    addrs: [",
    "      a, b],",
    "    interval: 5s}",
    "cache:",
    "  interval: 2s",
    "d1: 1",
    "d2: 2",
    "d3: 3",
    "d4: 4",
  ].join("\n");
  const v = localFilter.filter("what is the service interval?", "read_file", "{}", nested);
  expect(v.text).toContain("service:");
  expect(v.text).toContain("  interval: 45s");
  expect(v.text).not.toContain("cache:");
});

test("brackets inside quoted yaml values never count as flow structure", () => {
  const localFilter = loadToolFilter(filterFile)!;
  // review finding: bracketDelta honored double quotes only — a single-quoted `}` ended the flow early and
  // the collection's remaining fields presented as the enclosing mapping's own settings.
  const quoted = [
    "service:",
    "  interval: 45s",
    "  healthcheck: {",
    "    note: 'closes } here',",
    "    interval: 5s}",
    "cache:",
    "  interval: 2s",
    "d1: 1",
    "d2: 2",
    "d3: 3",
    "d4: 4",
  ].join("\n");
  const v = localFilter.filter("what is the service interval?", "read_file", "{}", quoted);
  expect(v.text).toContain("service:");
  expect(v.text).toContain("  interval: 45s");
  expect(v.text).not.toContain("cache:");
});

test("pytest failures, crash backtraces and factoid csv lookups extract deterministically", () => {
  const localFilter = loadToolFilter(filterFile)!;
  const pytest =
    Array.from({ length: 25 }, (_, i) => `tests/test_mod${i}.py::test_a PASSED`).join("\n") +
    "\ntests/test_payments.py::test_refund FAILED\ntests/test_payments.py::test_charge FAILED\ntests/test_auth.py::test_login PASSED\n===== 2 failed, 26 passed in 3.4s =====";
  const v = localFilter.filter("which tests failed?", "bash_output", "{}", pytest);
  expect(v.text).toContain("test_refund FAILED");
  expect(v.text).toContain("test_charge FAILED");
  expect(v.text).toContain("2 failed");
  expect(v.text).not.toContain("test_mod3");
  const log =
    Array.from({ length: 40 }, (_, i) => `2026-03-1${i % 9} INFO worker processed batch ${i}`).join("\n") +
    "\n2026-03-14T10:00:01 FATAL worker-2 crashed: java.lang.OutOfMemoryError: Java heap space\n    at com.app.BatchProcessor.run(BatchProcessor.java:412)\n    at com.app.Main.main(Main.java:10)";
  const v2 = localFilter.filter("what caused the worker crash?", "read_file", "{}", log);
  expect(v2.text).toContain("OutOfMemoryError");
  expect(v2.text).toContain("BatchProcessor");
  expect(v2.text).not.toContain("batch 17");
  const csv =
    "region,q1,q2,q3,q4\n" +
    Array.from({ length: 20 }, (_, i) => `region${i},${100 + i},${200 + i},${300 + i},${400 + i}`).join("\n") +
    "\nnorthern,412,389,521,470";
  const v3 = localFilter.filter("what was the q3 revenue for the northern region?", "read_file", "{}", csv);
  expect(v3.text).toContain("region,q1,q2,q3,q4");
  expect(v3.text).toContain("northern,412,389,521,470");
  expect(v3.text).not.toContain("region7");
});

test("crash traces keep python source lines and java caused-by chains, csv counts quotes as data", () => {
  const localFilter = loadToolFilter(filterFile)!;
  // review finding: python source lines between frames ended frame collection, dropping the final exception;
  // java `Caused by` lines never matched at all — either way the model saw a crash trace without the cause.
  const py =
    Array.from({ length: 20 }, (_, i) => `INFO step ${i} ok`).join("\n") +
    '\nTraceback (most recent call last):\n  File "worker.py", line 41, in run\n    process_batch(batch)\n  File "batch.py", line 12, in process_batch\n    validate(item)\nValueError: batch checksum mismatch';
  const v = localFilter.filter("what caused the worker crash?", "read_file", "{}", py);
  expect(v.text).toContain("ValueError: batch checksum mismatch");
  expect(v.text).toContain("process_batch(batch)");
  const jv =
    Array.from({ length: 20 }, (_, i) => `INFO step ${i} ok`).join("\n") +
    "\n2026-03-14 FATAL worker crashed: org.springframework.DataAccessException\n    at com.app.Dao.connect(Dao.java:88)\nCaused by: java.net.ConnectException: Connection refused\n    at java.net.Socket.connect(Socket.java:516)";
  const v2 = localFilter.filter("what caused the crash?", "read_file", "{}", jv);
  expect(v2.text).toContain("Caused by: java.net.ConnectException");
  // review finding: commas inside quoted csv fields are data, not delimiters — quoted rows must not inflate
  // the detected width or lose the header.
  const csvq =
    'region,q3,notes\n"northern, inc",521,"hit target, expanded"\nregion2,300,plain\nregion3,301,plain\nregion4,302,plain\nregion5,303,x';
  const v3 = localFilter.filter("what was the q3 revenue for the northern region?", "read_file", "{}", csvq);
  expect(v3.text).toContain('"northern, inc",521');
  expect(v3.text).toContain("region,q3,notes");
  // the causal gate: outage/diagnostic questions on csv keep the fail-open contract — rows a subject names
  // are context, and a compressed view must not pass them off as the answer.
  const csv2 =
    "service,status,notes\nsearch-api,degraded,deploy 2.14 saturated the queue\nother-1,active,ok\nother-2,active,ok\nother-3,active,ok";
  const v4 = localFilter.filter("what triggered the search-api outage?", "query_db", "{}", csv2);
  expect(v4.confidentNull).not.toBe(true);
});

test("value-of-column questions stay factoid however failure-flavored the column", () => {
  const localFilter = loadToolFilter(filterFile)!;
  // review finding: "what is the failure count" mentions failure, and the broad causal gate read the column
  // name as diagnostic intent — the extraction abstained and the count never reached the model.
  const csv = "service,failure_count,notes\nsearch-api,47,mostly timeouts\nother-1,0,ok\nother-2,1,ok\nother-3,0,ok";
  const v = localFilter.filter("what is the failure count for search-api?", "query_db", "{}", csv);
  expect(v.text).toContain("search-api,47");
  expect(v.text).toContain("failure_count");
});

test("unrelated indented records after a crash line are never admitted as frames", () => {
  const localFilter = loadToolFilter(filterFile)!;
  // review finding: any indented line after a fatal entry was admitted, so a record naming the requested
  // service posed as a frame and could satisfy the subject check while suppressing the actual cause. The
  // pass now admits only exact frame shapes — java `at` lines, python `File` lines with their single source
  // line, and exception chain lines.
  const log =
    Array.from({ length: 15 }, (_, i) => `INFO step ${i} ok`).join("\n") +
    "\n2026-03-14 FATAL worker crashed: java.lang.OutOfMemoryError\n    at com.app.BatchProcessor.run(BatchProcessor.java:412)\n  unrelated continuation about search-api deploy";
  const v = localFilter.filter("what caused the search-api crash?", "read_file", "{}", log);
  expect(v.text).toContain("BatchProcessor");
  const py =
    'Traceback (most recent call last):\n  File "worker.py", line 41, in run\n    process_batch(batch)\nValueError: checksum mismatch';
  const v2 = localFilter.filter("what caused the crash?", "read_file", "{}", py);
  expect(v2.text).toContain("ValueError: checksum mismatch");
  expect(v2.text).toContain("process_batch(batch)");
});

test("python caret markers and java suppressed entries never end the crash chain", () => {
  const localFilter = loadToolFilter(filterFile)!;
  // review finding: the scan stopped at python expression markers and java Suppressed lines, delivering a
  // trace without its final exception or cause chain.
  const py =
    'Traceback (most recent call last):\n  File "w.py", line 41, in run\n    process(batch)\n    ~~~~^^^^^^^\n  File "b.py", line 9, in process\n    check(x)\nValueError: bad checksum';
  const v = localFilter.filter("what caused the crash?", "read_file", "{}", py);
  expect(v.text).toContain("ValueError: bad checksum");
});

test("causal phrasing overrides the factoid bypass on value-flavored columns", () => {
  const localFilter = loadToolFilter(filterFile)!;
  // review finding: "what caused the error rate to spike" names a value column but asks for an explanation;
  // the factoid bypass compressed away the rows that explain the symptom.
  const csv =
    "service,error_rate,cause\nsearch-api,high,unknown\ndatabase,saturated,connection pool exhausted\no2,ok,none\no3,ok,none";
  const v = localFilter.filter("what caused the error rate to spike for search-api?", "query_db", "{}", csv);
  expect(v.confidentNull).not.toBe(true);
  // pure factoid lookups still extract beside it
  const csv2 = "service,failure_count,notes\nsearch-api,47,x\no1,0,ok\no2,1,ok\no3,0,ok";
  const v2 = localFilter.filter("what is the failure count for search-api?", "query_db", "{}", csv2);
  expect(v2.text).toContain("search-api,47");
});

test("crash marker rows match in linear time and quoted titles never read as diagnostic intent", () => {
  const localFilter = loadToolFilter(filterFile)!;
  // security finding: overlapping whitespace quantifiers in the marker regex backtracked against
  // caller-supplied tool text. The trimmed-line test is linear regardless of input shape.
  const evil =
    "FATAL worker crashed: java.lang.OutOfMemoryError\n    at com.app.X.run(X.java:1)\n" +
    " ".repeat(2000) +
    "~".repeat(1000);
  const t0 = Date.now();
  localFilter.filter("what caused the crash?", "read_file", "{}", evil);
  expect(Date.now() - t0).toBeLessThan(2000);
  // review finding: a lookup naming the "Why Search Failed" video is a factoid — the title inside quotes
  // is not the question's intent.
  const csv = "video,views,subscribers\nWhy Search Failed,1200,44\nother-1,300,2\nother-2,310,3\nother-3,320,5";
  const v = localFilter.filter('what are the view counts for the "Why Search Failed" video?', "query_db", "{}", csv);
  expect(v.text).toContain("Why Search Failed,1200");
  expect(v.text).toContain("video,views,subscribers");
});

test("apostrophes inside words never read as quote spans", () => {
  const localFilter = loadToolFilter(filterFile)!;
  // review finding: "what's the reason for search-api's latency spike" had its middle deleted when `'s ...'`
  // read as a quoted span — the diagnostic intent vanished and extraction could keep the symptom row alone.
  const csv =
    "service,latency,cause\nsearch-api,high,unknown\ndatabase,saturated,pool exhausted\no2,ok,none\no3,ok,none";
  const v = localFilter.filter("What's the reason for search-api's latency spike?", "query_db", "{}", csv);
  expect(v.confidentNull).not.toBe(true);
});

test("pretty-printed JSON fragments are completed to their record and filtered by subject", () => {
  const localFilter = loadToolFilter(filterFile)!;
  const out = JSON.stringify(
    {
      contracts: Array.from(
        { length: 6 },
        (_, i) =>
          ({
            id: `c${i}`,
            vendor: `vendor${i}`,
            renewal: `2026-0${(i % 9) + 1}-15`,
          }) as object,
      ).concat([{ id: "c441", vendor: "acme", renewal: "2026-04-30", value: 182000 }]),
    },
    null,
    2,
  );
  // live failure: renewal value lines were kept with every vendor/id binding stripped — the answer appeared
  // unbound among identical decoys, because the model scores identity fields as hash noise.
  const v = localFilter.filter("what is the renewal date for the acme contract?", "curl_api", "{}", out);
  expect(v.text).toContain("acme");
  expect(v.text).toContain("2026-04-30");
  expect(v.text).not.toContain("vendor0");
});

test("SQL result tables are extracted past confident-null on alien structure", () => {
  const localFilter = loadToolFilter(filterFile)!;
  const noise = Array.from(
    { length: 60 },
    (_, i) => `row ${i + 1}: id=${1000 + i} status=active region=us-east updated_at=2026-02-1${i % 9}`,
  ).join("\n");
  // live failure: the answer is a bare number with zero lexical overlap beneath a header that carries the
  // question's semantics — the whole table scored as a confident null even with no noise present at all.
  const v = localFilter.filter(
    "how many expired accounts are there?",
    "run_sql",
    "{}",
    `${noise}\n expired_count\n--------------\n     1432\n(1 row)`,
  );
  expect(v.confidentNull).toBe(false);
  expect(v.text).toContain("1432");
});

test("typeless natural questions never certify a null while live lines carry the subject", () => {
  const localFilter = loadToolFilter(filterFile)!;
  // live failure: "what caused the worker crash?" has no extractable evidence type, so the null gate's -6
  // fallback certified emptiness on an alien log shape whose FATAL line it scored at -22.
  const log = [
    ...Array.from({ length: 40 }, (_, i) => `2026-03-1${i % 9} INFO worker processed batch ${i}`),
    "2026-03-14T10:00:01 FATAL worker-2 crashed: java.lang.OutOfMemoryError: Java heap space",
  ].join("\n");
  const v = localFilter.filter("what caused the worker crash?", "read_file", "{}", log);
  expect(v.confidentNull).toBe(false);
  // tautological carriers still certify: the echo repeats the query because the user ran it
  const echoOut = ["$ npm run verify:sync-job", "", "PASS packages/service/case-1.test.ts"].join("\n");
  const v2 = localFilter.filter("Check sync-job: what is the current stopped?", "bash_output", "{}", echoOut);
  expect(v2.confidentNull).toBe(true);
});

test("compiler diagnostics extract as deterministic rows past the hash-noise lottery", () => {
  const localFilter = loadToolFilter(filterFile)!;
  // tsc-style rows score in the uniform negative mass and the whole output used to fail open uncompressed.
  const tsc = [
    "src/a.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.",
    "src/b.ts(7,22): error TS2304: Cannot find name 'foo'.",
    "src/c.ts(88,3): error TS2339: Property 'bar' does not exist on type 'Baz'.",
    "src/c.ts(90,1): error TS1005: ';' expected.",
    "src/d.ts(1,1): error TS1109: Expression expected.",
    "src/e.ts(5,5): error TS2554: Expected 2 arguments, but got 1.",
    ...Array.from({ length: 30 }, (_, i) => `noise padding line ${i} of the build log output`),
  ].join("\n");
  const v = localFilter.filter("what are the type errors?", "bash_output", "{}", tsc);
  expect(v.text).toContain("src/c.ts(88,3)");
  expect(v.text).toContain("src/c.ts(90,1)");
  expect(v.text).toContain("src/e.ts(5,5)");
  expect(v.text).not.toContain("noise padding line 5");
  // eslint-style rows use the path:line:col shape instead.
  const eslint = [
    ...Array.from({ length: 20 }, (_, i) => `lint scan progress chunk ${i}`),
    "/app/src/x.ts:10:5: error 'y' is not defined no-undef",
    "/app/src/z.ts:22:1: error Missing semicolon semi",
    "/app/src/w.ts:31:9: error Unexpected console statement no-console",
  ].join("\n");
  const v2 = localFilter.filter("what lint errors are there?", "bash_output", "{}", eslint);
  expect(v2.text).toContain("no-undef");
  expect(v2.text).toContain("Missing semicolon");
  expect(v2.text).not.toContain("progress chunk 4");
  // a question with no error/diagnostic intent never triggers the pass.
  const v3 = localFilter.filter("how many lines did the build print?", "bash_output", "{}", tsc);
  expect(v3.text).not.toContain("src/c.ts(88,3)");
});

test("compiler diagnostic extraction carries continuations, project labels, and honors severity", () => {
  const localFilter = loadToolFilter(filterFile)!;
  // multiline continuations: the explanation indented under one error is part of the answer.
  const multi = [
    "src/a.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.",
    "  The expected type comes from property 'timeout' which is declared here on type 'Config'.",
    "src/b.ts(7,22): error TS2304: Cannot find name 'foo'.",
    "src/c.ts(88,3): error TS2339: Property 'bar' does not exist.",
    "src/d.ts(1,1): error TS1109: Expression expected.",
    ...Array.from({ length: 20 }, (_, i) => `build noise padding line ${i}`),
  ].join("\n");
  const v1 = localFilter.filter("what are the type errors?", "bash_output", "{}", multi);
  expect(v1.text).toContain("declared here");
  // workspace labels: the package header line before a group travels with its rows.
  const ws = [
    "packages/auth",
    "src/a.ts(1,1): error TS2322: first error here",
    "src/b.ts(2,2): error TS2304: second error here",
    "packages/billing",
    "src/a.ts(3,3): error TS1109: third error here",
    "src/c.ts(4,4): error TS1005: fourth error here",
    ...Array.from({ length: 20 }, (_, i) => `more build noise ${i}`),
  ].join("\n");
  const v2 = localFilter.filter("what errors are in the build?", "bash_output", "{}", ws);
  expect(v2.text).toContain("packages/auth");
  expect(v2.text).toContain("packages/billing");
  // severity exclusivity: an errors question never receives warning rows smuggled through the run span.
  const mixed = [
    "src/a.ts(1,1): error TS2322: one",
    "src/b.ts(2,2): warning TS6666: wary",
    "src/c.ts(3,3): error TS1109: three",
    "src/d.ts(4,4): error TS1005: four",
    ...Array.from({ length: 20 }, (_, i) => `padding noise row ${i}`),
  ].join("\n");
  const v3 = localFilter.filter("what errors did the typecheck print?", "bash_output", "{}", mixed);
  expect(v3.text).toContain("TS2322");
  expect(v3.text).not.toContain("TS6666");
  // a warnings-only question on error-only output abstains rather than delivering the wrong severity.
  const v4 = localFilter.filter("what warnings did the typecheck print?", "bash_output", "{}", mixed);
  expect(v4.lines.length === 0 || !v4.text.includes("TS2322")).toBe(true);
});

test("diagnostic extraction: positional severity, severity-independent shape, all-or-nothing runs", () => {
  const localFilter = loadToolFilter(filterFile)!;
  // the word "warning" inside a filename is not a severity — src/warning.ts errors are still errors.
  const fn = [
    "src/warning.ts(1,1): error TS2322: real error one",
    "src/error.ts(2,2): error TS2304: real error two",
    "src/util.ts(3,3): error TS1109: real error three",
    ...Array.from({ length: 18 }, (_, i) => `noise row ${i}`),
  ].join("\n");
  const v1 = localFilter.filter("what errors are there?", "bash_output", "{}", fn);
  expect(v1.text).toContain("warning.ts(1,1)");
  // the output's shape is severity-independent: two errors plus one warning still shape a diagnostics output,
  // and the error rows extract for an errors question.
  const mixed2 = [
    "src/a.ts(1,1): error TS2322: e1",
    "src/b.ts(2,2): warning TS6: w1",
    "src/c.ts(3,3): error TS1109: e2",
    ...Array.from({ length: 18 }, (_, i) => `noise line ${i}`),
  ].join("\n");
  const v2 = localFilter.filter("what errors are there?", "bash_output", "{}", mixed2);
  expect(v2.text).toContain("TS2322");
  // extraction is uncapped and exact: every diagnostic row the build printed survives, however many there are —
  // a cutoff would silently drop errors, and abstaining wholesale can read as confident-empty instead.
  const big = Array.from({ length: 450 }, (_, i) => `src/f${i}.ts(${i},1): error TS2: err${i}`).join("\n");
  const v3 = localFilter.filter("what errors are there?", "bash_output", "{}", big);
  expect(v3.text).toContain("err0");
  expect(v3.text).toContain("err449");
  // distant runs never merge: build noise between two groups of diagnostics is not evidence.
  const distant = [
    "src/a.ts(1,1): error TS1: e1",
    ...Array.from({ length: 15 }, (_, i) => `interleaving build noise ${i}`),
    "src/b.ts(2,2): error TS2: e2",
    "src/c.ts(3,3): error TS3: e3",
  ].join("\n");
  const v4 = localFilter.filter("what errors are there?", "bash_output", "{}", distant);
  expect(v4.text).not.toContain("interleaving build noise 5");
  expect(v4.text).toContain("TS3");
  // an isolated error keeps its indented explanation even when it is the only matching row.
  const single = [
    "src/w.ts(1,1): error TS2322: the error",
    "  detail: incompatible property 'timeout' expected number here",
    "src/x.ts(2,2): warning TS6: w1",
    "src/y.ts(3,3): warning TS6: w2",
    ...Array.from({ length: 12 }, (_, i) => `noise row ${i}`),
  ].join("\n");
  const v5 = localFilter.filter("what errors are there?", "bash_output", "{}", single);
  expect(v5.text).toContain("incompatible property");
});

test("eslint stylish report rows extract with their file path labels", () => {
  const localFilter = loadToolFilter(filterFile)!;
  // eslint's default report is indented line:col rows under a bare file path — not path:line:col on one line.
  const stylish = [
    "src/a.ts(1,1): error TS2322: type error one",
    "src/b.ts(2,2): error TS2304: type error two",
    "/home/app/src/utils.ts",
    "  10:5  error  'foo' is not defined  no-undef",
    "  22:1  error  Missing semicolon  semi",
    "  31:9  warning  Unexpected console  no-console",
    ...Array.from({ length: 15 }, (_, i) => `build noise ${i}`),
  ].join("\n");
  const v = localFilter.filter("what lint errors are in utils?", "bash_output", "{}", stylish);
  expect(v.text).toContain("no-undef");
  expect(v.text).toContain("utils.ts");
  expect(v.text).not.toContain("build noise 5");
});

test("failure-status rows extract for failure questions whatever the table shape", () => {
  const localFilter = loadToolFilter(filterFile)!;
  // k8s get pods: the model can select the Error row and drop CrashLoopBackOff beside it — the compressed
  // output then reads as authoritative while incomplete. Both are evidence by status vocabulary alone.
  const k8s = [
    ...Array.from({ length: 15 }, (_, i) => `filler noise row number ${i}`),
    "NAME                    READY   STATUS             RESTARTS   AGE",
    "web-7d9f                1/1     Running            0          3d",
    "api-5c8b                0/1     CrashLoopBackOff   12         2d",
    "worker-3a2d             1/1     Running            1          5d",
    "cache-9f1e              0/1     Error              8          1d",
  ].join("\n");
  const v = localFilter.filter("which pods are crashing or failing?", "bash_output", "{}", k8s);
  expect(v.text).toContain("api-5c8b");
  expect(v.text).toContain("cache-9f1e");
  expect(v.text).not.toContain("worker-3a2d");
  // docker ps: an exited container is a failure row however the columns align.
  const dps = [
    ...Array.from({ length: 12 }, (_, i) => `noise row ${i}`),
    "CONTAINER ID   IMAGE          STATUS                    NAMES",
    "a1b2           web:latest     Up 3 days                 web",
    "c3d4           api:v2         Exited (1) 2 hours ago    api",
    "e5f6           db:15          Up 3 days                 db",
  ].join("\n");
  const v2 = localFilter.filter("which containers stopped or exited?", "bash_output", "{}", dps);
  expect(v2.text).toContain("c3d4");
  expect(v2.text).not.toContain("a1b2");
  // negated mentions are not failures.
  const neg = [
    ...Array.from({ length: 12 }, (_, i) => `filler row ${i}`),
    "scan complete: no errors found",
    "api-5c8b CrashLoopBackOff restarting",
  ].join("\n");
  const v3 = localFilter.filter("what is crashing?", "bash_output", "{}", neg);
  expect(v3.text).not.toContain("no errors found");
  expect(v3.text).toContain("CrashLoopBackOff");
});

test("what broke is identification and extracts failure rows", () => {
  const localFilter = loadToolFilter(filterFile)!;
  // "what broke?" asks WHICH thing broke — the failure rows themselves are the answer, and treating the
  // phrasing as causal skips extraction toward a confident-null on exactly the outputs that carry the answer.
  const t = [
    ...Array.from({ length: 12 }, (_, i) => `noise filler ${i}`),
    "c3d4  api:v2  Exited (1) 2h ago   api",
    "e5f6  db:15   Up 3 days           db",
  ].join("\n");
  const v = localFilter.filter("what broke?", "bash_output", "{}", t);
  expect(v.text).toContain("Exited (1)");
  expect(v.text).not.toContain("db:15");
  // multi-digit exit codes and npm ERR rows are failure rows too.
  const t2 = [...Array.from({ length: 10 }, (_, i) => `noise ${i}`), "c3d4  api  Exited (137) 2h ago  api"].join("\n");
  const v2 = localFilter.filter("which containers exited?", "bash_output", "{}", t2);
  expect(v2.text).toContain("Exited (137)");
});

test("terraform plan extraction carries the asked action's comments, blocks and summary", () => {
  const localFilter = loadToolFilter(filterFile)!;
  // the heading alone reads as an answer while carrying nothing — the destroy comments and their resource
  // blocks are the evidence, and the created resources stay out of a destroy-scoped question.
  const tf = [
    ...Array.from({ length: 16 }, (_, i) => `filler noise row number ${i}`),
    "Terraform will perform the following actions:",
    "  # aws_instance.web will be destroyed",
    '  - resource "aws_instance" "web" {',
    '      - instance_type = "t3.micro" -> null',
    "    }",
    "  # aws_instance.api will be created",
    '  + resource "aws_instance" "api" {',
    '      + instance_type = "t3.large"',
    "    }",
    "Plan: 1 to add, 0 to change, 1 to destroy.",
  ].join("\n");
  const v = localFilter.filter("what will be destroyed?", "bash_output", "{}", tf);
  expect(v.text).toContain("aws_instance.web will be destroyed");
  expect(v.text).toContain('resource "aws_instance" "web"');
  expect(v.text).toContain("1 to destroy");
  expect(v.text).not.toContain("will be created");
  expect(v.text).not.toContain("filler noise");
  // an unscoped plan question keeps both actions.
  const v2 = localFilter.filter("what does the terraform plan say?", "bash_output", "{}", tf);
  expect(v2.text).toContain("will be destroyed");
  expect(v2.text).toContain("will be created");
});

test("terraform extraction strips ansi, counts replacements as destruction, and carries plan errors", () => {
  const localFilter = loadToolFilter(filterFile)!;
  const ansi = [
    ...Array.from({ length: 14 }, (_, i) => `filler noise row number ${i}`),
    "Terraform will perform the following actions:",
    "\x1b[0m  # aws_instance.web will be destroyed\x1b[0m",
    '\x1b[31m  - resource "aws_instance" "web" {\x1b[0m',
    '\x1b[31m      - instance_type = "t3.micro" -> null\x1b[0m',
    "    }",
    "\x1b[0m  # aws_instance.api must be replaced\x1b[0m",
    '\x1b[33m +/- resource "aws_instance" "api" {\x1b[0m',
    "    }",
    "Plan: 1 to add, 0 to change, 2 to destroy.",
  ].join("\n");
  const v = localFilter.filter("what will be destroyed?", "bash_output", "{}", ansi);
  expect(v.text).toContain("aws_instance.web");
  // a replacement deletes the existing resource — it is destruction however terraform phrases it.
  expect(v.text).toContain("aws_instance.api");
  // a plan that errored never loses the error beside partial actions.
  const errored = [
    ...Array.from({ length: 12 }, (_, i) => `noise row ${i}`),
    "Error: Invalid provider configuration",
    "  provider aws: invalid credentials in profile",
    "  # aws_instance.web will be destroyed",
    '  - resource "aws_instance" "web" {',
    "    }",
    "Plan: 0 to add, 0 to change, 1 to destroy.",
  ].join("\n");
  const v2 = localFilter.filter("what will be destroyed?", "bash_output", "{}", errored);
  expect(v2.text).toContain("Invalid provider configuration");
  expect(v2.text).toContain("invalid credentials");
});

test("access-log server errors and go test failures extract as failure rows", () => {
  const localFilter = loadToolFilter(filterFile)!;
  // access-log rows are uniform noise to the model; the 5xx rows are the answer to an error question.
  const nginx = [
    ...Array.from({ length: 16 }, (_, i) => `filler noise row number ${i}`),
    '10.0.0.1 - - [01/Jan] "GET /api/pay HTTP/1.1" 500 812',
    '10.0.0.2 - - [01/Jan] "GET /api/ok HTTP/1.1" 200 120',
    '10.0.0.3 - - [01/Jan] "POST /api/pay HTTP/1.1" 500 900',
    '10.0.0.2 - - [01/Jan] "GET /health HTTP/1.1" 200 12',
  ].join("\n");
  const v = localFilter.filter("which requests returned 500 errors?", "bash_output", "{}", nginx);
  expect(v.text).toContain("10.0.0.1");
  expect(v.text).toContain("10.0.0.3");
  expect(v.text).not.toContain("/health");
  // go test failure rows are failure vocabulary however the runner prints them.
  const gotest = [
    ...Array.from({ length: 12 }, (_, i) => `noise ${i}`),
    "--- FAIL: TestAuth (0.02s)",
    "    auth_test.go:42: expected true got false",
    "--- FAIL: TestCache (0.01s)",
    "FAIL",
    "ok  \tgithub.com/app/util\t0.3s",
  ].join("\n");
  const v2 = localFilter.filter("which tests failed?", "bash_output", "{}", gotest);
  expect(v2.text).toContain("TestAuth");
  expect(v2.text).toContain("TestCache");
});

test("access-log extraction parses status positionally and scopes by code and endpoint", () => {
  const localFilter = loadToolFilter(filterFile)!;
  // byte counts after the status never read as error codes: 200 521 is a success with a long body.
  const pos = [
    ...Array.from({ length: 12 }, (_, i) => `noise filler ${i}`),
    '10.0.0.1 - - [01/Jan] "GET /a HTTP/1.1" 200 521 0.012 "ref" "agent"',
    '10.0.0.2 - - [01/Jan] "GET /b HTTP/1.1" 500 812 0.100 "ref" "agent"',
    '10.0.0.3 - - [01/Jan] "GET /c HTTP/1.1" 200 400 0.010 "ref" "agent"',
  ].join("\n");
  const v = localFilter.filter("what errors are in the log?", "bash_output", "{}", pos);
  expect(v.text).toContain("500 812");
  expect(v.text).not.toContain("200 521");
  // asked codes scope exactly: a 500 question never receives 502s, a 404 question is answered by 404 rows.
  const codes = [
    ...Array.from({ length: 12 }, (_, i) => `noise ${i}`),
    '10.0.0.1 - - [01/Jan] "GET /a HTTP/1.1" 500 812',
    '10.0.0.2 - - [01/Jan] "GET /b HTTP/1.1" 502 300',
    '10.0.0.3 - - [01/Jan] "GET /c HTTP/1.1" 200 120',
  ].join("\n");
  const v2 = localFilter.filter("which requests returned 500?", "bash_output", "{}", codes);
  expect(v2.text).toContain("500 812");
  expect(v2.text).not.toContain("502");
  // endpoint-scoped questions keep the endpoint's rows whatever their status.
  const ep = [
    ...Array.from({ length: 12 }, (_, i) => `noise ${i}`),
    '10.0.0.1 - - [01/Jan] "GET /api/pay HTTP/1.1" 200 120',
    '10.0.0.2 - - [01/Jan] "GET /api/charge HTTP/1.1" 503 300',
    '10.0.0.3 - - [01/Jan] "GET /api/pay HTTP/1.1" 500 812',
  ].join("\n");
  const v3 = localFilter.filter("is /api/pay erroring?", "bash_output", "{}", ep);
  expect(v3.text).toContain("api/pay");
});

test("access-log extraction answers 4xx class questions with client errors", () => {
  const localFilter = loadToolFilter(filterFile)!;
  const t = [
    ...Array.from({ length: 12 }, (_, i) => `noise ${i}`),
    '10.0.0.1 - - [01/Jan] "GET /a HTTP/1.1" 401 512',
    '10.0.0.2 - - [01/Jan] "GET /b HTTP/1.1" 500 300',
    '10.0.0.3 - - [01/Jan] "GET /c HTTP/1.1" 404 120',
    '10.0.0.4 - - [01/Jan] "GET /d HTTP/1.1" 200 100',
  ].join("\n");
  const v = localFilter.filter("what 4xx errors are in the log?", "bash_output", "{}", t);
  expect(v.text).toContain("401");
  expect(v.text).toContain("404");
  expect(v.text).not.toContain("500 300");
});

test("failure extraction covers jsonl level vocabulary rows", () => {
  const localFilter = loadToolFilter(filterFile)!;
  const pad = Array.from({ length: 6 }, (_, i) => `noise filler line ${i} with mundane text`).join("\n");
  const t = `${pad}\n{"level":"info","msg":"request handled","ms":12}\n{"level":"error","msg":"db connection failed","err":"timeout"}\n{"level":"info","msg":"request handled","ms":8}\n{"level":"error","msg":"upstream 502","service":"billing"}`;
  const v = localFilter.filter("what errors occurred in the service log?", "bash_output", "{}", t);
  expect(v.text).toContain("db connection failed");
  expect(v.text).toContain("upstream 502");
  expect(v.text).not.toContain('ms":12');
});

test("failure extraction covers jest and vitest unicode failure marks", () => {
  const localFilter = loadToolFilter(filterFile)!;
  const pad = Array.from({ length: 6 }, (_, i) => `noise filler line ${i} with mundane text`).join("\n");
  const jestOut = `${pad}\nPASS src/utils.test.ts\nFAIL src/auth.test.ts\n  ✕ validates expired tokens (12 ms)\n  ✓ validates fresh tokens\nTests: 1 failed, 14 passed, 15 total`;
  const vj = localFilter.filter("which tests failed?", "bash_output", "{}", jestOut);
  expect(vj.text).toContain("validates expired tokens");
  const vitestOut = `${pad}\n ✓ src/cart.test.ts (4 tests) 12ms\n × src/pay.test.ts (2 tests | 1 failed) 8ms\n   × processes refunds\nTest Files  1 failed | 1 passed (2)`;
  const vv = localFilter.filter("which test files failed?", "bash_output", "{}", vitestOut);
  expect(vv.text).toContain("pay.test.ts");
  expect(vv.text).toContain("processes refunds");
});

test("diff extraction binds hunks to the named file and drops other files", () => {
  const localFilter = loadToolFilter(filterFile)!;
  const pad = Array.from({ length: 6 }, (_, i) => `noise filler line ${i} with mundane text`).join("\n");
  const t = `${pad}\ndiff --git a/src/auth.ts b/src/auth.ts\nindex 1234..5678 100644\n--- a/src/auth.ts\n+++ b/src/auth.ts\n@@ -10,7 +10,7 @@ validate(token)\n-  return jwt.verify(token, secret);\n+  return jwt.verify(token, secret, { algorithms: ['RS256'] });\ndiff --git a/src/other.ts b/src/other.ts\n--- a/src/other.ts\n+++ b/src/other.ts\n@@ -1,2 +1,2 @@\n-old\n+new`;
  const v = localFilter.filter("what changed in auth.ts?", "bash_output", "{}", t);
  expect(v.text).toContain("RS256");
  expect(v.text).toContain("auth.ts");
  expect(v.text).not.toContain("other.ts");
});

test("diff extraction keeps horizontal-rule deletions and blank context, excludes siblings", () => {
  const localFilter = loadToolFilter(filterFile)!;
  const pad = Array.from({ length: 6 }, (_, i) => `noise filler line ${i} with mundane text`).join("\n");
  const t = `${pad}\ndiff --git a/docs/guide.md b/docs/guide.md\n--- a/docs/guide.md\n+++ b/docs/guide.md\n@@ -5,7 +5,6 @@\n intro text\n-----\n more text\ndiff --git a/docs/other.md b/docs/other.md\n--- a/docs/other.md\n+++ b/docs/other.md\n@@ -1,2 +1,2 @@\n-x\n+y`;
  const v = localFilter.filter("what changed in guide.md?", "bash_output", "{}", t);
  expect(v.text).toContain("-----");
  expect(v.text).not.toContain("other.md");
  const sib = `${pad}\ndiff --git a/src/auth.ts b/src/auth.ts\n--- a/src/auth.ts\n+++ b/src/auth.ts\n@@ -1,2 +1,2 @@\n-old\n+new\ndiff --git a/src/billing.ts b/src/billing.ts\n--- a/src/billing.ts\n+++ b/src/billing.ts\n@@ -1,2 +1,2 @@\n-x\n+y`;
  const v2 = localFilter.filter("what changed in src/auth.ts?", "bash_output", "{}", sib);
  expect(v2.text).toContain("auth.ts");
  expect(v2.text).not.toContain("billing");
});

test("diff extraction binds literal basenames and both sides of renames", () => {
  const localFilter = loadToolFilter(filterFile)!;
  const pad = Array.from({ length: 6 }, (_, i) => `noise filler line ${i} with mundane text`).join("\n");
  const t = `${pad}\ndiff --git a/src/main.ts b/src/main.ts\n--- a/src/main.ts\n+++ b/src/main.ts\n@@ -1,2 +1,2 @@\n-old\n+new\ndiff --git a/src/billing.ts b/src/billing.ts\n--- a/src/billing.ts\n+++ b/src/billing.ts\n@@ -1,2 +1,2 @@\n-x\n+y`;
  const v = localFilter.filter("what changed in src/main.ts?", "bash_output", "{}", t);
  expect(v.text).toContain("main.ts");
  expect(v.text).not.toContain("billing");
  const r = `${pad}\ndiff --git a/src/auth.ts b/src/session.ts\n--- a/src/auth.ts\n+++ b/src/session.ts\n@@ -1,2 +1,2 @@\n-old\n+new`;
  const v2 = localFilter.filter("what happened to src/auth.ts?", "bash_output", "{}", r);
  expect(v2.text).toContain("session.ts");
});

test("numeric identifier questions bind rows carrying the port with their column header", () => {
  const localFilter = loadToolFilter(filterFile)!;
  const pad = Array.from({ length: 6 }, (_, i) => `noise filler line ${i} with mundane text`).join("\n");
  const t = `${pad}\nNetid State  Recv-Q Send-Q Local Address:Port  Peer Address:Port Process\nudp   UNCONN 0      0      127.0.0.53%lo:53   0.0.0.0:*       users:(("systemd-resolve",pid=812,fd=12))\ntcp   LISTEN 0      511    0.0.0.0:5432        0.0.0.0:*       users:(("postgres",pid=2103,fd=6))\ntcp   LISTEN 0      511    0.0.0.0:8080        0.0.0.0:*       users:(("node",pid=4821,fd=22))`;
  const v = localFilter.filter("which process is listening on port 5432?", "bash_output", "{}", t);
  expect(v.text).toContain("postgres");
  expect(v.text).toContain("Netid");
  expect(v.text).not.toContain("systemd-resolve");
});

test("not-running questions extract pending lifecycle states, and basenames respect extension boundaries", () => {
  const localFilter = loadToolFilter(filterFile)!;
  const pad = Array.from({ length: 6 }, (_, i) => `noise filler line ${i} with mundane text`).join("\n");
  const pods = `${pad}\nweb-x    1/1   Running            0  3d\napi-y    0/1   Pending            0  5m\ncache-z  0/1   ContainerCreating  0  2m`;
  const v = localFilter.filter("which pods are not running?", "bash_output", "{}", pods);
  expect(v.text).toContain("api-y");
  expect(v.text).toContain("cache-z");
  const tsOnly = `${pad}\ndiff --git a/src/main.ts b/src/main.ts\n--- a/src/main.ts\n+++ b/src/main.ts\n@@ -1,2 +1,2 @@\n-old\n+new`;
  const v2 = localFilter.filter("what changed in main.tsx?", "bash_output", "{}", tsOnly);
  expect(v2.text).not.toContain("+new");
});

test("an error row with nested informational metadata still certifies through its own level", () => {
  const localFilter = loadToolFilter(filterFile)!;
  const pad = Array.from({ length: 6 }, (_, i) => `noise filler line ${i} with mundane text`).join("\n");
  const t = `${pad}\n{"level":"info","msg":"ok"}\n{"meta":{"level":"info","trace":"abc"},"level":"error","msg":"db failed"}\n{"level":"error","msg":"upstream 502"}`;
  const v = localFilter.filter("what errors occurred?", "bash_output", "{}", t);
  expect(v.text).toContain("db failed");
  expect(v.text).toContain("upstream 502");
});

test("an info row quoting an error-level payload is not a failure row", () => {
  const localFilter = loadToolFilter(filterFile)!;
  const pad = Array.from({ length: 6 }, (_, i) => `noise filler line ${i} with mundane text`).join("\n");
  const t = `${pad}\n{"level":"info","msg":"recovered; prior row was {\\"level\\":\\"error\\"} but no errors now"}\n{"level":"error","msg":"upstream 502"}\n{"level":"info","msg":"ok"}`;
  const v = localFilter.filter("what errors occurred?", "bash_output", "{}", t);
  expect(v.text).toContain("upstream 502");
  expect(v.text).not.toContain("recovered");
});

test("shape-certified error rows survive no-errors phrasing in their message", () => {
  const localFilter = loadToolFilter(filterFile)!;
  const pad = Array.from({ length: 6 }, (_, i) => `noise filler line ${i} with mundane text`).join("\n");
  const t = `${pad}\n{"level":"info","msg":"ok"}\n{"level":"error","msg":"sync failed; cache reported no errors from upstream","err":"timeout"}\n{"level":"error","msg":"upstream 502"}`;
  const v = localFilter.filter("what errors occurred?", "bash_output", "{}", t);
  expect(v.text).toContain("sync failed");
  expect(v.text).toContain("upstream 502");
});

test("failure extraction covers gradle, compose, ssh and systemd failure vocabulary", () => {
  const localFilter = loadToolFilter(filterFile)!;
  const pad = Array.from({ length: 6 }, (_, i) => `noise filler line ${i} with mundane text`).join("\n");
  const gradle = `${pad}\ncom.example.UserServiceTest > createUser FAILED\n    java.lang.AssertionError: expected:<200> but was:<500>\ncom.example.UserServiceTest > deleteUser PASSED\n3 tests completed, 1 failed`;
  const v = localFilter.filter("which tests failed?", "bash_output", "{}", gradle);
  expect(v.text).toContain("createUser");
  const compose = `${pad}\nweb-1    running (unhealthy)\ndb-1     running (healthy)\nworker-1 exited (1)`;
  const v2 = localFilter.filter("which services are unhealthy?", "bash_output", "{}", compose);
  expect(v2.text).toContain("worker-1");
  const ssh = `${pad}\ndebug1: Connecting to bastion port 22\nssh: connect to host bastion port 22: Operation timed out`;
  const v3 = localFilter.filter("why did the ssh connection fail?", "bash_output", "{}", ssh);
  expect(v3.text).toContain("Operation timed out");
  const systemd = `${pad}\n   Active: failed (Result: exit-code) since Mon\n  Process: 4821 (code=exited, status=1/FAILURE)\nJan 05 host nginx[4821]: nginx: [emerg] bind() failed (98: Address already in use)`;
  const v4 = localFilter.filter("why did the nginx service fail?", "bash_output", "{}", systemd);
  expect(v4.text).toContain("emerg");
});

test("git-log messages carry their commit headers", () => {
  const localFilter = loadToolFilter(filterFile)!;
  const t = [
    ...Array.from({ length: 6 }, (_, i) => `noise filler line ${i} with mundane text`),
    "commit a1b2c3d4e5f6",
    "Author: Priya <p@x.com>",
    "Date: Mon Jan 5",
    "",
    "    fix auth timeout in token refresh",
    "",
    "commit b2c3d4e5f6a7",
    "Author: Sam <s@x.com>",
    "",
    "    bump deps",
  ].join("\n");
  const v = localFilter.filter("which commit fixed the auth timeout bug?", "bash_output", "{}", t);
  expect(v.text).toContain("fix auth timeout");
  expect(v.text).toContain("a1b2c3d4");
});

test("access-log extraction honors negated status classes", () => {
  const localFilter = loadToolFilter(filterFile)!;
  const t = [
    ...Array.from({ length: 12 }, (_, i) => `noise ${i}`),
    '10.0.0.1 - - [01/Jan] "GET /a HTTP/1.1" 404 512',
    '10.0.0.2 - - [01/Jan] "GET /b HTTP/1.1" 500 300',
    '10.0.0.3 - - [01/Jan] "GET /c HTTP/1.1" 200 120',
  ].join("\n");
  const v = localFilter.filter("show 4xx errors, not 5xx errors", "bash_output", "{}", t);
  expect(v.text).toContain("404");
  expect(v.text).not.toContain("500 300");
});

describe("operational build, curl, extremum and permission extraction", () => {
  const filter = loadToolFilter(filterFile)!;
  test("webpack error blocks extract with their detail lines", () => {
    const out = [
      "Hash: a1b2c3",
      "Time: 4200ms",
      "",
      "ERROR in ./src/pages/checkout.tsx",
      "Module not found: Error: Can't resolve '@stripe/react' in '/app/src/pages'",
      "",
      "ERROR in ./src/utils/api.ts:45:12",
      "TS2304: Cannot find name 'fetchConfig'.",
      "",
      "webpack compiled with 2 errors",
    ].join("\n");
    const r = filter!.filter("what errors did the build produce?", "bash_output", "{}", out);
    const kept = (r.lines as number[]).map((i) => out.split("\n")[i] ?? "");
    expect(kept.some((l) => l.includes("TS2304"))).toBe(true);
    expect(kept.some((l) => l.includes("stripe"))).toBe(true);
  });

  test("curl verbose 429 status line extracts for failure questions", () => {
    const out = [
      "* Connected to api.example.com port 443",
      "> GET /v1/users HTTP/2",
      "< HTTP/2 429",
      "< retry-after: 120",
      "< content-type: application/json",
      '{"error":"rate limit exceeded"}',
    ].join("\n");
    const r = filter!.filter("why is the api failing?", "bash_output", "{}", out);
    const kept = (r.lines as number[]).map((i) => out.split("\n")[i] ?? "");
    expect(kept.some((l) => l.includes("429"))).toBe(true);
  });

  test("the highest-memory row extracts from ps output with its header", () => {
    const rows = ["USER PID %CPU %MEM VSZ RSS TTY STAT START TIME COMMAND"];
    for (let i = 0; i < 10; i++)
      rows.push(`user ${1000 + i} 1.0 2.${i} 100000 20000 ? Ssl Dec01 0:0${i} /usr/bin/svc${i}`);
    rows.push("user 9999 3.0 24.7 500000 300000 ? Ssl Dec01 9:09 /usr/bin/java");
    const out = rows.join("\n");
    const r = filter!.filter("which process is using the most memory?", "bash_output", "{}", out);
    const kept = (r.lines as number[]).map((i) => out.split("\n")[i] ?? "");
    expect(kept.some((l) => l.includes("java"))).toBe(true);
    expect(kept.some((l) => l.includes("svc3"))).toBe(false);
    expect(kept.some((l) => l.startsWith("USER"))).toBe(true);
  });

  test("the fullest filesystem extracts from df output", () => {
    const out = [
      "Filesystem     1K-blocks     Used Available Use% Mounted on",
      "/dev/sda1 51200000 48000000 2000000 96% /",
      "/dev/sdb1 204800000 100000000 104800000 49% /var",
      "tmpfs 8192000 100000 8092000 2% /tmp",
    ].join("\n");
    const r = filter!.filter("which filesystem is fullest?", "bash_output", "{}", out);
    const kept = (r.lines as number[]).map((i) => out.split("\n")[i] ?? "");
    expect(kept.some((l) => l.includes("sda1"))).toBe(true);
    expect(kept.some((l) => l.includes("sdb1"))).toBe(false);
  });

  test("the named file's ls row extracts for permission questions", () => {
    const out = [
      "-rw-r--r-- 1 alice dev 2048 Dec 1 config.yaml",
      "-rwxr-xr-x 1 bob   dev 8192 Dec 2 deploy.sh",
      "-rw------- 1 root  root 512 Dec 3 secrets.env",
    ].join("\n");
    const r = filter!.filter("is the secrets.env file readable by others?", "bash_output", "{}", out);
    const kept = (r.lines as number[]).map((i) => out.split("\n")[i] ?? "");
    expect(kept.some((l) => l.includes("secrets.env"))).toBe(true);
  });
});

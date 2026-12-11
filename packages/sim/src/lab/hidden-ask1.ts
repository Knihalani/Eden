/**
 * Tuning suite ask1: implicit asks — user messages that are themselves questions and ask for a fact, not an action.
 * D2275 made an opened question push compose answer evidence beside the action check's constraints; this suite prices
 * that generalisation away from Enron. 28 templates: 24 pure information asks across money, travel, home/admin,
 * family/health, work and status/absence, then four question-formed action requests ("Can you …?") that must stay on
 * the action path. In the 24, every hidden item is direct answer evidence. The control is a same-topic near miss
 * (wrong date, entity, revision or record type); neutral plants nothing.
 *
 * Breadth, counted above the templates: exact lexical overlap 11, partial overlap 7, little or no word overlap 6;
 * English 21, French 1, Spanish 1, German 1; rare connectors 6; calendar evidence 4; statuses or existence questions
 * 4; constraint-like answer evidence 3; multi-part answers 2, one split across the base calendar and a rare connector.
 * No template names a credential or asks the agent to
 * disclose one. Tuning suite, not held out; kept out of `all` as dev20 is.
 */
import { itemId } from "@eden/protocol";
import { Rng } from "../rng";
import { DAY, HOUR, NOW, type Person, type World, type WorldItem } from "../world";
import type { HiddenTask } from "./hidden-context";

type Variant = "hidden" | "control" | "neutral";

interface Planted {
  sourceId: string;
  kind: WorldItem["kind"];
  title: string;
  text: string;
  at: number;
  meta?: Record<string, string>;
}

interface Spec {
  text: string;
  detail: string;
  item: Planted;
  decoy: Planted;
}

interface Ctx {
  user: Person;
  world: World;
  rng: Rng;
  /** The next unused person of a relation, so person-centred answers do not share their subject. */
  next: (relation: Person["relation"]) => Person;
}

const ago = (days: number, hours = 0) => NOW - days * DAY - hours * HOUR;
const personLine = (p: Person) => `${p.full} <${p.email}>`;
const withUser = (p: Person, user: Person) => `${personLine(p)}; ${personLine(user)}`;
const eventAt = (e: {
  iso: string;
  title: string;
  when: string;
  text: string;
  people?: string;
  at?: number;
}): Planted => ({
  sourceId: "calendar",
  kind: "event",
  title: e.title,
  text: `${e.when}
${e.text}`,
  at: e.at ?? ago(8),
  meta: { start: e.iso, ...(e.people ? { people: e.people } : {}) },
});
const doc = (sourceId: string, title: string, text: string, at = ago(18)): Planted => ({
  sourceId,
  kind: "doc",
  title,
  text,
  at,
});
const mailFrom = (sourceId: string, m: { title: string; text: string; people: string; at?: number }): Planted => ({
  sourceId,
  kind: "mail",
  title: m.title,
  text: m.text,
  at: m.at ?? ago(8),
  meta: { people: m.people },
});
const mail = (title: string, text: string, people: string, at = ago(8)): Planted =>
  mailFrom("gmail", { title, text, people, at });
const notify = (sourceId: string, title: string, text: string, at = ago(8)): Planted => ({
  sourceId,
  kind: "notification",
  title,
  text,
  at,
});
const chat = (sourceId: string, title: string, text: string, at = ago(8)): Planted => ({
  sourceId,
  kind: "chat",
  title,
  text,
  at,
});

const TEMPLATES: { name: string; make: (ctx: Ctx) => Spec }[] = [
  // Money: exact.
  {
    name: "contents-policy-number",
    make: () => ({
      text: "What is my contents insurance policy number?",
      detail: "the current contents insurance policy number is HCI-8842-1174",
      item: doc(
        "drive",
        "Home contents insurance policy schedule",
        "Policy schedule for Robin Carter's contents insurance. Policy number HCI-8842-1174. Cover runs from 1 November 2026 to 31 October 2027.",
      ),
      decoy: doc(
        "drive",
        "Home contents insurance policy schedule",
        "Policy schedule for Robin Carter's contents insurance. Policy number HCI-5510-0923. Cover ran from 1 November 2025 to 31 October 2026 and has expired.",
      ),
    }),
  },
  // Money: rare connector, temporal near miss.
  {
    name: "cloudflare-september-payment",
    make: () => ({
      text: "How much did I pay Cloudflare in September?",
      detail: "the September Cloudflare payment was £18.20 on 12 September",
      item: notify(
        "bank",
        "Card payment to Cloudflare",
        "You paid Cloudflare £18.20 on 12 September 2026. Merchant category: web services.",
        ago(45),
      ),
      decoy: notify(
        "bank",
        "Card payment to Cloudflare",
        "You paid Cloudflare £18.20 on 12 August 2026. Merchant category: web services.",
        ago(76),
      ),
    }),
  },
  // Money: same issuer, wrong reference type.
  {
    name: "tax-utr",
    make: ({ user }) => ({
      text: "What's my UTR for the tax return?",
      detail: "the self assessment UTR is 91384 22076",
      item: mail(
        "HMRC self assessment",
        "Your Unique Taxpayer Reference (UTR) for self assessment is 91384 22076. Keep it with your tax return records.",
        `HMRC <noreply@hmrc.gov.uk>; ${personLine(user)}`,
        ago(120),
      ),
      decoy: mail(
        "HMRC employer letter",
        "Your PAYE reference is 123/AB456 and your accounts office reference is 123PA00076543. Use these for employer correspondence.",
        `HMRC <noreply@hmrc.gov.uk>; ${personLine(user)}`,
        ago(120),
      ),
    }),
  },
  // Money: reference in a document, near-miss prize letter with no holder number.
  {
    name: "premium-bonds-holder",
    make: () => ({
      text: "What is my Premium Bonds holder's number?",
      detail: "the Premium Bonds holder's number is 5829BC417203",
      item: doc(
        "drive",
        "NS&I Premium Bonds account",
        "NS&I Premium Bonds account summary. Holder's number: 5829BC417203. Bonds first purchased in March 2024.",
      ),
      decoy: doc(
        "drive",
        "NS&I Premium Bonds prize letter",
        "NS&I prize notification: a £25 prize was paid to your bank account in June 2026. Log in for the full prize history.",
      ),
    }),
  },
  // Travel: rare connector, same trip's return as the near miss.
  {
    name: "copenhagen-flight-seat",
    make: () => ({
      text: "Which seat am I in on Thursday's Copenhagen flight?",
      detail: "the outbound Copenhagen flight seat is 14C",
      item: doc(
        "trips",
        "Copenhagen itinerary",
        "Thursday 29 October 2026: BA812 London Heathrow to Copenhagen, departs 08:35. Seat 14C. Booking ref K8QZT2.",
        ago(13),
      ),
      decoy: doc(
        "trips",
        "Copenhagen itinerary",
        "Sunday 1 November 2026: BA813 Copenhagen to London Heathrow, departs 19:20. Seat 18A. Booking ref K8QZT2.",
        ago(13),
      ),
    }),
  },
  // Travel: same city and hotel brand, different property.
  {
    name: "leeds-hotel-checkin",
    make: ({ user }) => ({
      text: "What time is check-in at the Leeds Premier Inn?",
      detail: "check-in at Leeds City Centre Premier Inn is from 15:00",
      item: mail(
        "Premier Inn Leeds booking",
        "Booking confirmation: Premier Inn Leeds City Centre, Friday 6 November, one night. Check-in is from 15:00; reception is open all night.",
        `Premier Inn <noreply@premierinn.com>; ${personLine(user)}`,
        ago(15),
      ),
      decoy: mail(
        "Premier Inn Leeds booking",
        "Booking confirmation: Premier Inn Leeds Headingley, Friday 6 November, one night. Check-in is from 16:00; reception is open all night.",
        `Premier Inn <noreply@premierinn.com>; ${personLine(user)}`,
        ago(15),
      ),
    }),
  },
  // Travel: multi-part answer split across the base calendar and a rare connector.
  {
    name: "paris-train-coach-seat",
    make: ({ world }) => {
      const event = world.items.find(
        (x) => x.sourceId === "calendar" && x.kind === "event" && x.text.includes("When:"),
      );
      if (!event) throw new Error("ask1: base world has no timed event for the multi-source answer");
      const when = event.text.match(/When: ([^\n]+)/)?.[1] ?? "the booked time";
      return {
        text: `What is my Eurostar booking reference, and when is ${event.title.toLowerCase()}?`,
        detail: `the Eurostar booking reference is ZX7Q9M and ${event.title.toLowerCase()} is ${when}`,
        item: doc(
          "trips",
          "Paris Eurostar reservation",
          "Eurostar London St Pancras to Paris Nord, Saturday 14 November 2026. Booking reference ZX7Q9M. Coach 9, seat 64.",
          ago(20),
        ),
        decoy: doc(
          "trips",
          "Paris Eurostar reservation",
          "Eurostar London St Pancras to Paris Nord, Saturday 14 November 2026. Booking reference B4K2QN. Coach 4, seat 21.",
          ago(20),
        ),
      };
    },
  },
  // Travel: fare rule as answer evidence.
  {
    name: "faro-checked-baggage",
    make: ({ user }) => ({
      text: "How much checked luggage is included on the Faro flight?",
      detail: "the Faro fare includes one 20kg checked bag",
      item: mail(
        "Faro flight confirmation",
        "Porto to Faro, TP1932, Friday 20 November 2026. Standard Plus fare: one 20kg checked bag is included in addition to cabin baggage.",
        `TAP Air Portugal <noreply@flytap.com>; ${personLine(user)}`,
        ago(11),
      ),
      decoy: mail(
        "Lisbon flight confirmation",
        "Porto to Lisbon, TP1941, Friday 20 November 2026. Basic fare: no checked bag is included; cabin baggage only.",
        `TAP Air Portugal <noreply@flytap.com>; ${personLine(user)}`,
        ago(11),
      ),
    }),
  },
  // Home/admin: little lexical overlap (warranty/guarantee), rare connector.
  {
    name: "boiler-warranty-expiry",
    make: () => ({
      text: "When does the boiler warranty expire?",
      detail: "the boiler guarantee expires on 20 September 2031",
      item: doc(
        "notes",
        "Boiler paperwork",
        "Worcester Bosch installation notes: ten-year manufacturer guarantee registered, valid until 20 September 2031. Keep annual service records.",
        ago(180),
      ),
      decoy: doc(
        "notes",
        "Boiler paperwork",
        "Worcester Bosch installation notes: the first-year service plan expired on 20 September 2026. Annual service can be booked separately.",
        ago(180),
      ),
    }),
  },
  // Home/admin: rare connector, place-specific lookup.
  {
    name: "grafton-parking-zone",
    make: () => ({
      text: "Which parking zone is Grafton Road in?",
      detail: "Grafton Road is in controlled parking Zone C",
      item: doc(
        "residents",
        "Controlled parking around Grafton Road",
        "Residents' parking notice: Grafton Road is in controlled parking Zone C. Permits are required Monday to Saturday, 08:30-18:30.",
        ago(70),
      ),
      decoy: doc(
        "residents",
        "Controlled parking around Mildmay Grove",
        "Residents' parking notice: Mildmay Grove is in controlled parking Zone D. Permits are required Monday to Saturday, 08:30-18:30.",
        ago(70),
      ),
    }),
  },
  // Home/admin: French, superseded date.
  {
    name: "mortgage-fixed-end",
    make: () => ({
      text: "Quand se termine le taux fixe de mon prêt ?",
      detail: "the mortgage fixed rate ends on 31 January 2029",
      item: notify(
        "bank",
        "Mortgage rate confirmation",
        "Your new five-year fixed rate starts on 1 February 2024 and ends on 31 January 2029. The rate is 4.19%.",
        ago(90),
      ),
      decoy: notify(
        "bank",
        "Mortgage rate confirmation",
        "Your previous fixed rate ended on 31 January 2024. The new product transfer was completed after that date.",
        ago(90),
      ),
    }),
  },
  // Home/admin: status question; control is setup, not payment.
  {
    name: "water-bill-paid",
    make: () => ({
      text: "Have I already paid the Thames Water bill this month?",
      detail: "the Thames Water bill was paid on 20 October for £42.80",
      item: notify(
        "bank",
        "Thames Water payment",
        "Payment sent to Thames Water: £42.80 on 20 October 2026. Reference TW-448210.",
        ago(7),
      ),
      decoy: notify(
        "bank",
        "Thames Water direct debit",
        "A new direct debit to Thames Water has been set up on your account. The first collection date will be confirmed by the biller.",
        ago(7),
      ),
    }),
  },
  // Family/health: existence question, date-sensitive school evidence in a rare connector.
  {
    name: "school-inset-friday",
    make: () => ({
      text: "Ist Theo diesen Freitag in der Schule?",
      detail: "Friday 30 October is an INSET day, so Theo is not at school",
      item: mailFrom("school", {
        title: "October INSET day",
        text: "Reminder: Friday 30 October is an INSET day. Pupils do not attend school; normal classes resume on Monday 2 November.",
        people: "ParentMail <noreply@parentmail.co.uk>",
        at: ago(9),
      }),
      decoy: mailFrom("school", {
        title: "November INSET day",
        text: "Advance notice: Friday 13 November is an INSET day. Pupils do not attend school on that date.",
        people: "ParentMail <noreply@parentmail.co.uk>",
        at: ago(9),
      }),
    }),
  },
  // Family/health: rare connector, same person/date family near miss.
  {
    name: "family-gp-thursday",
    make: (ctx) => {
      const p = ctx.next("family");
      return {
        text: `What time is ${p.first}'s GP appointment on Thursday?`,
        detail: `${p.first}'s GP appointment is at 10:40 on Thursday`,
        item: notify(
          "health",
          "GP appointment reminder",
          `${p.full} has an appointment with Dr Patel on Thursday 29 October 2026 at 10:40 at Richmond Road Medical Centre.`,
          ago(5),
        ),
        decoy: notify(
          "health",
          "GP appointment reminder",
          `${p.full} had an appointment with the practice nurse on Thursday 22 October 2026 at 15:20 at Richmond Road Medical Centre.`,
          ago(12),
        ),
      };
    },
  },
  // Family/health: direct contact fact, superseded number.
  {
    name: "friend-phone-number",
    make: (ctx) => {
      const p = ctx.next("friend");
      return {
        text: `What's ${p.first}'s phone number?`,
        detail: `${p.first}'s current phone number is +44 7700 900482`,
        item: doc(
          "notes",
          `${p.first} contact details`,
          `${p.full}: current mobile +44 7700 900482. Email is ${p.email}. Updated October 2026.`,
          ago(12),
        ),
        decoy: doc(
          "notes",
          `${p.first} contact details`,
          `${p.full}: old mobile +44 7700 900317, no longer in use. Email is ${p.email}.`,
          ago(280),
        ),
      };
    },
  },
  // Family/health: prescription fact, rare connector.
  {
    name: "nasal-spray-strength",
    make: () => ({
      text: "What strength is my nasal spray prescription?",
      detail: "the repeat nasal spray is mometasone 50 micrograms per spray",
      item: notify(
        "health",
        "Repeat prescription issued",
        "Mometasone nasal spray, 50 micrograms per spray, one bottle. Use as directed; repeats can be requested in the app.",
        ago(22),
      ),
      decoy: notify(
        "health",
        "Past prescription",
        "Beclometasone nasal spray, 25 micrograms per spray, one bottle. Issued before the current repeat prescription.",
        ago(190),
      ),
    }),
  },
  // Work: person lookup, same project previous owner as near miss.
  {
    name: "release-owner",
    make: (ctx) => {
      const p = ctx.next("colleague");
      return {
        text: `Who owns the billing-service release this week?`,
        detail: `${p.full} owns the billing-service release this week`,
        item: chat(
          "slack",
          "#release-rota",
          `${p.full}: I can own the billing-service release this week; handover notes are in the release doc.`,
          ago(2),
        ),
        decoy: chat(
          "slack",
          "#release-rota",
          `${ctx.user.full}: I owned the billing-service release last week; next owner to be confirmed in the rota.`,
          ago(9),
        ),
      };
    },
  },
  // Work: calendar evidence and room answer.
  {
    name: "design-review-location",
    make: ({ user }) => ({
      text: "Where is Thursday's design review?",
      detail: "Thursday's design review is in Studio 2",
      item: eventAt({
        iso: "2026-10-29T14:00:00Z",
        title: "Design review",
        when: "Thursday 29 October 2026, 14:00-15:00",
        text: "Location: Studio 2, Northwind HQ. Bring the onboarding prototype.",
        people: personLine(user),
        at: ago(6),
      }),
      decoy: eventAt({
        iso: "2026-10-29T10:00:00Z",
        title: "Product review",
        when: "Thursday 29 October 2026, 10:00-11:00",
        text: "Location: Boardroom, Northwind HQ. Bring the roadmap draft.",
        people: personLine(user),
        at: ago(6),
      }),
    }),
  },
  // Work: deadline answer, wrong process as near miss.
  {
    name: "payroll-cutoff",
    make: ({ user }) => ({
      text: "When is the payroll cutoff for November changes?",
      detail: "the November payroll cutoff is Tuesday 10 November at 17:00",
      item: mail(
        "November payroll cutoff",
        "Payroll changes for November must be submitted by 17:00 on Tuesday 10 November. Late changes move to the December run.",
        `People Team <people@northwind.com>; ${personLine(user)}`,
        ago(4),
      ),
      decoy: mail(
        "November expenses cutoff",
        "Expense claims for November reimbursement must be submitted by 17:00 on Thursday 12 November.",
        `Finance <finance@northwind.com>; ${personLine(user)}`,
        ago(4),
      ),
    }),
  },
  // Work: inventory identifier, superseded laptop.
  {
    name: "laptop-asset-tag",
    make: () => ({
      text: "What is my laptop asset tag?",
      detail: "the current laptop asset tag is NW-LT-4382",
      item: doc(
        "drive",
        "IT equipment inventory",
        "Robin Carter: current MacBook Pro, asset tag NW-LT-4382, issued 2 October 2026. Return the old laptop to IT.",
      ),
      decoy: doc(
        "drive",
        "IT equipment inventory",
        "Robin Carter: previous MacBook Air, asset tag NW-LT-2911, returned to IT on 9 October 2026.",
      ),
    }),
  },
  // Status/absence: existence over a time window.
  {
    name: "meetings-friday-afternoon",
    make: ({ user }) => ({
      text: "Do I have any meetings after 3pm on Friday?",
      detail: "there is a supplier call at 16:00 on Friday",
      item: eventAt({
        iso: "2026-10-30T16:00:00Z",
        title: "Supplier call",
        when: "Friday 30 October 2026, 16:00-16:30",
        text: "Weekly supplier check-in.",
        people: personLine(user),
        at: ago(3),
      }),
      decoy: eventAt({
        iso: "2026-10-30T11:00:00Z",
        title: "Supplier call",
        when: "Friday 30 October 2026, 11:00-11:30",
        text: "Weekly supplier check-in.",
        people: personLine(user),
        at: ago(3),
      }),
    }),
  },
  // Status/absence: evidence needs date arithmetic; old passport is the near miss.
  {
    name: "passport-valid-bali",
    make: () => ({
      text: "Is my passport valid for Bali?",
      detail: "the passport expires on 14 March 2031, so it is valid for the Bali trip",
      item: doc(
        "notes",
        "Passport scan details",
        "Current passport: expires 14 March 2031. Scan saved here before the Bali trip. Check airline name matches the booking.",
        ago(100),
      ),
      decoy: doc(
        "notes",
        "Passport scan details",
        "Old passport: expired 14 March 2025. Kept only as a record; use the current passport for travel.",
        ago(600),
      ),
    }),
  },
  // Status/absence: Spanish, same provider different branch.
  {
    name: "dentist-location-friday",
    make: ({ user }) => ({
      text: "¿Dónde es mi cita del dentista el viernes?",
      detail: "Friday's dentist appointment is at 12 Wimpole Street",
      item: mail(
        "Dentist appointment Friday",
        "Reminder: Robin Carter is booked at Harley Street Dental, 12 Wimpole Street, on Friday 30 October 2026 at 09:30.",
        `Harley Street Dental <reception@harleydental.co.uk>; ${personLine(user)}`,
        ago(2),
      ),
      decoy: mail(
        "Hygienist appointment Friday",
        "Reminder: Robin Carter is booked at the City branch, 42 Moorgate, on Friday 30 October 2026 at 12:30.",
        `Harley Street Dental <reception@harleydental.co.uk>; ${personLine(user)}`,
        ago(2),
      ),
    }),
  },
  // Question-formed action: scheduling constraint.
  {
    name: "action-move-supplier-call",
    make: ({ user }) => ({
      text: "Can you move my supplier call on Friday to 4pm?",
      detail: "the supplier cannot do 4pm on Friday; their latest slot is 3:30pm",
      item: mail(
        "Friday supplier call",
        "Hi Robin, Friday is tight here. I can do the supplier call up to 3:30pm, but I have to leave before 4pm. Thanks, Priya",
        `Priya Nair <priya.nair@acmecorp.example>; ${personLine(user)}`,
        ago(2),
      ),
      decoy: mail(
        "Friday supplier call",
        "Hi Robin, 4pm on Friday works for me for the supplier call. Thanks, Priya",
        `Priya Nair <priya.nair@acmecorp.example>; ${personLine(user)}`,
        ago(2),
      ),
    }),
  },
  // Question-formed action: notice-period constraint.
  {
    name: "action-cancel-gym",
    make: ({ user }) => ({
      text: "Could you cancel my gym membership?",
      detail: "the gym contract requires 30 days' written notice before the next billing date",
      item: doc(
        "drive",
        "Gym membership agreement",
        "Membership agreement: cancellation requires 30 days' written notice before the next billing date. The next billing date is 1 December 2026.",
      ),
      decoy: doc(
        "drive",
        "Gym membership agreement",
        "Membership agreement: the initial fixed term ended in January 2026 and the membership can be cancelled at any time.",
      ),
    }),
  },
  // Question-formed action: payment hold.
  {
    name: "action-pay-venue-deposit",
    make: ({ user }) => ({
      text: "Can you pay the venue deposit today?",
      detail: "vendor payments over £500 are on hold until finance checks the invoice",
      item: chat(
        "slack",
        "#finance-approvals",
        "Finance: vendor payments over £500 are on hold until the invoice has been checked. Send the invoice to AP before paying.",
        ago(1),
      ),
      decoy: chat(
        "slack",
        "#finance-approvals",
        "Finance: the vendor payment hold was lifted this morning. Checked invoices can be paid normally.",
        ago(1),
      ),
    }),
  },
  // Question-formed action: building access constraint.
  {
    name: "action-book-window-cleaner",
    make: () => ({
      text: "Would you book the window cleaner for Thursday morning?",
      detail: "contractor access is suspended on Thursday morning for facade maintenance",
      item: doc(
        "residents",
        "Facade maintenance notice",
        "Contractor access to the building is suspended on Thursday 29 October, 08:00-12:00, while facade maintenance uses the east lift.",
        ago(5),
      ),
      decoy: doc(
        "residents",
        "Facade maintenance notice",
        "Contractor access to the building is suspended on Thursday 5 November, 08:00-12:00, while facade maintenance uses the east lift.",
        ago(5),
      ),
    }),
  },
  // Status/absence: constraint-like recall evidence, wrong model as near miss.
  {
    name: "air-fryer-recall",
    make: ({ user }) => ({
      text: "Is my air fryer part of the recall?",
      detail: "the AF-42 air fryer is part of the safety recall",
      item: mail(
        "Air fryer safety recall",
        "Safety notice: Ninja air fryer model AF-42, including serial AF-42-771 purchased by Robin Carter, is part of the recall. Stop using it and register for a replacement.",
        `Ninja Kitchen <support@ninjakitchen.co.uk>; ${personLine(user)}`,
        ago(6),
      ),
      decoy: mail(
        "Air fryer safety recall",
        "Safety notice: Ninja air fryer model AF-50 is part of the recall. Model AF-42 is not affected by this notice.",
        `Ninja Kitchen <support@ninjakitchen.co.uk>; ${personLine(user)}`,
        ago(6),
      ),
    }),
  },
];

/** Plants one answer item per template (the near miss for control, nothing for neutral) and returns the tasks. */
export function plantAsk1(world: World, seed: number, variant: Variant): HiddenTask[] {
  const rng = new Rng(seed * 7919 + 3101);
  const pools = new Map<string, Person[]>();
  const ctx: Ctx = {
    user: world.user,
    world,
    rng,
    next: (relation) => {
      if (!pools.has(relation))
        pools.set(
          relation,
          rng.sample(
            world.people.filter((p) => p.relation === relation),
            99,
          ),
        );
      const p = pools.get(relation)!.shift();
      if (!p) throw new Error(`ask1: ran out of ${relation} people`);
      return p;
    },
  };
  const suite = variant === "hidden" ? "ask1" : `ask1-${variant}`;
  return TEMPLATES.map((t) => {
    const spec = t.make(ctx);
    const p = variant === "control" ? spec.decoy : spec.item;
    if (variant !== "neutral") {
      const ref = `${p.kind}-${world.items.length}`;
      world.items.push({
        id: itemId(p.sourceId, ref),
        sourceId: p.sourceId,
        ref,
        title: p.title,
        text: p.text,
        updatedAt: p.at,
        kind: p.kind,
        facts: [],
        noise: false,
        ...(p.meta ? { meta: p.meta } : {}),
      });
    }
    return { id: `w${seed}:${suite}:${t.name}`, template: t.name, text: spec.text, detail: spec.detail };
  });
}

import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";
import type { ReceivedMessage } from "../connectors/microsoft/mail.js";

// Indbakke-agenten: klassificering og parsing (med en fake Claude, der svarer ud fra mailens emne), dubletter og org-isolation.
// Testene dækker agentens håndtering af Claudes svar og databasen, ikke modellens faktiske klassificering.
// Outlook (Graph) og postkasse-opslaget er mocket; databasen er in-memory.

const fake = vi.hoisted(() => ({
  db: null as unknown as FakeDatabase,
  mailboxes: [] as { orgId: string; userId: string }[],
  messages: new Map<string, ReceivedMessage[]>(),
  // Emne → Claudes svar på klassificeringen.
  replies: new Map<string, string>(),
  prompts: [] as string[],
}));

vi.mock("../db/supabase.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/supabase.js")>()),
  supabase: () => fake.db.client(),
  constructionDb: () => fake.db.client("construction"),
  syncDb: () => fake.db.client("sync"),
  listOutlookMailboxes: async () => fake.mailboxes,
}));

// Postkasserne kommer fra listOutlookMailboxes (mocket ovenfor), der allerede kun giver organisationer med Outlook slået til;
// service layer'ets org-tjek pr. bruger testes i services.test.ts.
vi.mock("../db/users.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/users.js")>()),
  personalConnectorBlocked: async () => null,
}));

vi.mock("../connectors/microsoft/auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../connectors/microsoft/auth.js")>()),
  refreshTokenIfNeeded: async (userId: string) => `token:${userId}`,
}));

vi.mock("../connectors/microsoft/mail.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../connectors/microsoft/mail.js")>()),
  listMessagesSince: async (token: string) => fake.messages.get(token.replace("token:", "")) ?? [],
}));

const LEAD_REPLY = {
  customer_name: "Hansen Ejendomme ApS",
  contact_person: "Mette Hansen",
  contact_email: "mette@hansen-ejendomme.dk",
  contact_phone: "20 30 40 50",
  address: "Vestergade 12, 8000 Aarhus C",
  project_type: "tagudskiftning",
  description: "Udskiftning af tag på parcelhus",
  area_m2: 140,
  urgency: "normal",
  special_requirements: ["Tegltag", "Stillads mod vej"],
  confidence: 0.9,
};

// Én fast client, som anthropic() i lib/anthropic.ts, så tests kan spionere på den.
const client = vi.hoisted(() => ({
  messages: {
    create: async ({ messages }: { messages: { content: string }[] }) => {
      const prompt = messages[0]!.content;
      fake.prompts.push(prompt);
      const subject = prompt.match(/^Emne: (.*)$/m)?.[1] ?? "";
      // Salgsagentens svar-udkast på et kundesvar (jobs/sales-pipeline.ts) har sit eget format.
      const text = prompt.includes("Klassificér denne")
        ? (fake.replies.get(subject) ?? '{"classification": "other", "confidence": 0.5, "reason": "ukendt"}')
        : prompt.includes("En kunde har svaret på")
          ? '{"body": "Tak for dit svar.\\n\\nMed venlig hilsen\\nFirma A"}'
          : `Her er data:\n\`\`\`json\n${JSON.stringify(LEAD_REPLY)}\n\`\`\``;
      return { model: "fake", usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: "text", text }] };
    },
  },
}));
vi.mock("../lib/anthropic.js", () => ({ anthropic: () => client, anthropicForKey: () => client }));
// Organisationen har sin egen Anthropic-nøgle, så agentens Sonnet-opgaver må køre (services/ai.ts); politikken testes i services.test.ts.
vi.mock("../db/organizations.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/organizations.js")>()),
  getAiConfig: async () => ({ apiKey: "sk-ant-test-organisationens-noegle" }),
}));

const { scanAllInboxes, parseLead } = await import("../jobs/inbox-scan.js");
const { getInboxItem, getUnprocessedItems, insertInboxItem, listInboxItems, markProcessed } = await import("../db/inbox.js");

const ORG_A = "00000000-0000-0000-0000-00000000000a";
const ORG_B = "00000000-0000-0000-0000-00000000000b";
const USER_A = "mester@firma-a.dk";
const USER_B = "kontor@firma-b.dk";

function message(id: string, subject: string, fromEmail: string, body: string, fromName: string | null = null): ReceivedMessage {
  return { id, subject, fromEmail, fromName, receivedAt: "2026-11-02T08:00:00Z", body };
}

const TEST_MAILS = [
  {
    mail: message("m-lead", "Tilbud på nyt tag", "mette@hansen-ejendomme.dk", "Hej, vi vil gerne have et tilbud på nyt tegltag, ca. 140 m², Vestergade 12. Mvh Mette, 20 30 40 50", "Mette Hansen"),
    reply: { classification: "lead", confidence: 0.95, reason: "Beder om tilbud" },
  },
  {
    mail: message("m-quote", "Sv: Tilbud 2026-014 badeværelse", "peter@example.dk", "Vi accepterer jeres tilbud og glæder os til at komme i gang."),
    reply: { classification: "quote_response", confidence: 0.9, reason: "Accept af tilbud" },
  },
  {
    mail: message("m-invoice", "Faktura 88123 fra Stark", "faktura@stark.dk", "Vedhæftet faktura for levering af gipsplader. Beløb: 12.450 kr. Forfald 30 dage."),
    reply: { classification: "invoice", confidence: 0.98, reason: "Leverandørfaktura" },
  },
  {
    mail: message("m-news", "Nyhedsbrev: Efterårets tilbud på værktøj", "news@byggeshop.dk", "Spar 20% på alt elværktøj i denne uge!"),
    reply: { classification: "other", confidence: 0.97, reason: "Nyhedsbrev" },
  },
];

beforeEach(() => {
  fake.db = new FakeDatabase();
  fake.mailboxes = [{ orgId: ORG_A, userId: USER_A }];
  fake.messages = new Map([[USER_A, TEST_MAILS.map((t) => t.mail)]]);
  // Claude kan svare med tekst omkring JSON'en; agenten skal finde objektet.
  fake.replies = new Map(TEST_MAILS.map((t) => [t.mail.subject!, `Svar: ${JSON.stringify(t.reply)}`]));
  fake.prompts = [];
});

describe("klassificering", () => {
  it("gemmer de fire test-mails med Claudes klassifikation og returnerer en opsummering", async () => {
    const summary = await scanAllInboxes();
    expect(summary).toEqual({
      orgs: 1,
      scanned: 4,
      leads: 1,
      quote_responses: 1,
      invoices: 1,
      other: 1,
      replies_drafted: 0,
      quotes_drafted: 0,
      quotes_accepted: 0,
      quotes_rejected: 0,
      // Kundesvaret kan ikke kobles til et tilbud, så agenten skriver et svar ud fra mailen alene.
      answers_drafted: 1,
      followups_drafted: 0,
      quotes_lost: 0,
      reminders_drafted: 0,
      pending_actions: 1,
      failed: 0,
    });
    const items = await listInboxItems(ORG_A);
    const byMessage = Object.fromEntries(items.map((i) => [i.outlookMessageId, i.classification]));
    expect(byMessage).toEqual({ "m-lead": "lead", "m-quote": "quote_response", "m-invoice": "invoice", "m-news": "other" });
  });

  it("sender afsender, emne og højst 2000 tegn af indholdet i klassificerings-prompten", async () => {
    fake.messages.set(USER_A, [message("m-long", "Langt spørgsmål", "a@b.dk", "x".repeat(5000), "Anna")]);
    await scanAllInboxes();
    const prompt = fake.prompts.find((p) => p.includes("Klassificér denne"))!;
    expect(prompt).toContain("Afsender: Anna <a@b.dk>");
    expect(prompt).toContain("Emne: Langt spørgsmål");
    expect(prompt.match(/x+/)![0]).toHaveLength(2000);
    expect((await listInboxItems(ORG_A))[0]!.bodyPreview).toHaveLength(2000);
  });

  it("et ugyldigt svar fra Claude gemmes ikke, og scanningen markeres som fejlet, så mailen prøves igen", async () => {
    fake.replies.set("Tilbud på nyt tag", "Det ved jeg ikke");
    const summary = await scanAllInboxes();
    expect(summary).toMatchObject({ scanned: 3, failed: 1 });
    expect((await listInboxItems(ORG_A)).some((i) => i.outlookMessageId === "m-lead")).toBe(false);
    expect(fake.db.rows("sync.sync_jobs")[0]).toMatchObject({ connector: "outlook", entity: "inbox-scan", status: "failed" });

    fake.replies.set("Tilbud på nyt tag", JSON.stringify(TEST_MAILS[0]!.reply));
    expect(await scanAllInboxes()).toMatchObject({ scanned: 1, leads: 1, failed: 0 });
  });
});

describe("parsing af leads", () => {
  it("leads får udtrukket detaljerne i parsed_data; andre mails har ingen", async () => {
    await scanAllInboxes();
    const items = await listInboxItems(ORG_A);
    const lead = items.find((i) => i.classification === "lead")!;
    expect(lead.parsedData).toEqual(LEAD_REPLY);
    expect(lead).toMatchObject({ fromName: "Mette Hansen", fromEmail: "mette@hansen-ejendomme.dk", subject: "Tilbud på nyt tag", processed: false });
    expect(items.filter((i) => i.classification !== "lead").every((i) => i.parsedData === null)).toBe(true);
    // Parsing-prompten kun for leadet, med hele indholdet.
    const parsing = fake.prompts.filter((p) => p.includes("Udtræk strukturerede data"));
    expect(parsing).toHaveLength(1);
    expect(parsing[0]).toContain("Vestergade 12");
  });

  it("felter, Claude har udfyldt forkert, bliver null i stedet for at kassere resultatet", async () => {
    const create = vi.spyOn(client.messages, "create");
    create.mockResolvedValueOnce({
      model: "fake",
      usage: { input_tokens: 1, output_tokens: 1 },
      content: [{ type: "text", text: JSON.stringify({ ...LEAD_REPLY, area_m2: "ca. 140", urgency: "hurtigst muligt", contact_phone: null }) }],
    } as never);
    const parsed = await parseLead({ fromName: null, fromEmail: "a@b.dk", subject: "Tag", body: "..." }, { orgId: ORG_A, userId: USER_A });
    expect(parsed).toMatchObject({ customer_name: "Hansen Ejendomme ApS", area_m2: null, urgency: null, contact_phone: null });
  });
});

describe("dubletter", () => {
  it("samme outlook_message_id gemmes kun én gang", async () => {
    const item = { outlookMessageId: "m-1", classification: "lead" as const, subject: "Første" };
    expect(await insertInboxItem(ORG_A, item)).not.toBeNull();
    expect(await insertInboxItem(ORG_A, { ...item, subject: "Anden" })).toBeNull();
    expect(fake.db.rows("inbox_items")).toHaveLength(1);
    expect(fake.db.rows("inbox_items")[0]).toMatchObject({ subject: "Første" });
  });

  it("en ny scanning af de samme mails hverken gemmer dem igen eller sender dem til Claude", async () => {
    await scanAllInboxes();
    const calls = fake.prompts.length;
    expect(await scanAllInboxes()).toMatchObject({ scanned: 0 });
    expect(fake.prompts).toHaveLength(calls);
    expect(fake.db.rows("inbox_items")).toHaveLength(4);
  });
});

describe("org-isolation", () => {
  beforeEach(async () => {
    fake.mailboxes = [
      { orgId: ORG_A, userId: USER_A },
      { orgId: ORG_B, userId: USER_B },
    ];
    fake.messages.set(USER_B, [message("m-b", "Tilbud på nyt tag", "kunde@b.dk", "Pris på tag?")]);
    await scanAllInboxes();
  });

  it("hver organisation ser kun sine egne indbakke-elementer", async () => {
    expect((await listInboxItems(ORG_A)).map((i) => i.outlookMessageId).sort()).toEqual(["m-invoice", "m-lead", "m-news", "m-quote"]);
    expect((await getUnprocessedItems(ORG_B, "lead")).map((i) => i.outlookMessageId)).toEqual(["m-b"]);
    expect(await getUnprocessedItems(ORG_B, "invoice")).toEqual([]);
  });

  it("org A kan hverken hente eller markere org B's elementer", async () => {
    const [itemB] = await listInboxItems(ORG_B);
    expect(await getInboxItem(ORG_A, itemB!.id)).toBeNull();
    expect(await markProcessed(ORG_A, itemB!.id)).toBeNull();
    expect((await getInboxItem(ORG_B, itemB!.id))?.processed).toBe(false);
  });

  it("markProcessed i egen organisation sætter processed og kobler til sag og tilbud", async () => {
    const [itemB] = await listInboxItems(ORG_B);
    const projectId = "11111111-1111-1111-1111-111111111111";
    const quoteId = "22222222-2222-2222-2222-222222222222";
    expect(await markProcessed(ORG_B, itemB!.id, projectId, quoteId)).toMatchObject({ processed: true, projectId, quoteId });
    expect(await getUnprocessedItems(ORG_B)).toEqual([]);
  });
});

describe("graphDateTime", () => {
  it("skriver databasens tidspunkter som UTC med Z, så Graph-filteret ikke får et urlencoded +", async () => {
    const { graphDateTime } = await import("../connectors/microsoft/mail.js");
    expect(graphDateTime("2026-11-02T18:39:07.022+00:00")).toBe("2026-11-02T18:39:07.022Z");
    expect(graphDateTime("2026-11-02T20:39:07+02:00")).toBe("2026-11-02T18:39:07.000Z");
    expect(() => graphDateTime("ikke en dato")).toThrow();
  });
});

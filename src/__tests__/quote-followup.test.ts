import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";
import type { ReceivedMessage } from "../connectors/microsoft/mail.js";

// Tilbuds-agentens sprint 3: opfølgning på sendte tilbud og kundesvar, som indbakke-agenten kobler til tilbud.
// Databasen er in-memory; Outlook (hentning og afsendelse) og Claude er mocket. Claude-svarene er faste, så testene dækker
// agentens håndtering af svarene, ikke modellens klassificering.

const fake = vi.hoisted(() => ({
  db: null as unknown as FakeDatabase,
  sent: [] as { to: string[]; subject: string; body: string }[],
  mailboxes: [] as { orgId: string; userId: string }[],
  messages: new Map<string, ReceivedMessage[]>(),
  // Svaret på svar-klassificeringen ("En kunde har svaret på et tilbud").
  responseReply: "",
  responsePrompts: [] as string[],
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
  sendMessage: async (_token: string, args: (typeof fake.sent)[number]) => {
    fake.sent.push(args);
    return `Sendt til ${args.to.join(", ")}`;
  },
}));

const client = vi.hoisted(() => ({
  messages: {
    create: async ({ messages }: { messages: { content: string }[] }) => {
      const prompt = messages[0]!.content;
      let text = '{"classification": "quote_response", "confidence": 0.9, "reason": "Svar på tilbud"}';
      if (prompt.includes("En kunde har svaret på et tilbud")) {
        fake.responsePrompts.push(prompt);
        text = fake.responseReply;
      }
      return { model: "fake", usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: "text", text }] };
    },
  },
}));
vi.mock("../lib/anthropic.js", () => ({ anthropic: () => client, anthropicForKey: () => client }));
// Organisationen har sin egen Anthropic-nøgle, så agentens Sonnet-opgaver må køre (services/ai.ts); politikken testes i services.test.ts.
vi.mock("../db/organizations.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/organizations.js")>()),
  getAiConfig: async () => ({ apiKey: "sk-ant-test-organisationens-noegle" }),
}));

const { listPendingFollowups, sendQuoteFollowup, buildFollowupEmail, markQuoteLostTool } = await import("../connectors/inbox/followups.js");
const { scanAllInboxes } = await import("../jobs/inbox-scan.js");
const { listInboxItems } = await import("../db/inbox.js");
const { getFollowupState } = await import("../db/quote-followups.js");

const ORG_A = "00000000-0000-0000-0000-00000000000a";
const ORG_B = "00000000-0000-0000-0000-00000000000b";
const USER_A = "mester@firma-a.dk";
const NOW = new Date("2026-11-20T12:00:00Z");
const daysAgo = (days: number, from = NOW) => new Date(from.getTime() - days * 24 * 60 * 60 * 1000).toISOString();

interface QuoteSeed {
  org?: string;
  customer?: string;
  email?: string | null;
  status?: string;
  sentDaysAgo?: number | null;
  followups?: number;
  lastFollowupDaysAgo?: number | null;
  price?: number;
}

// Kunde, sag og tilbud med én linje til en fast pris. Dage regnes fra NOW for listen og fra nu for afsendelse og scanning.
function seedQuote({ org = ORG_A, customer = "Hansen Byg", email = "kontakt@hansenbyg.dk", status = "sendt", sentDaysAgo = 5, followups = 0, lastFollowupDaysAgo = null, price = 245_000 }: QuoteSeed = {}, from = NOW) {
  const [c] = fake.db.seed("construction.customers", [{ org_id: org, name: customer, contact_person: "Peter Hansen", email }]);
  const [p] = fake.db.seed("construction.projects", [{ org_id: org, customer_id: c!.id, title: `Tagudskiftning, ${customer}`, type: "tagudskiftning", status: "tilbud_sendt" }]);
  const [q] = fake.db.seed("construction.quotes", [
    {
      org_id: org,
      project_id: p!.id,
      version: 1,
      status,
      total_amount: price,
      sent_at: sentDaysAgo === null ? null : daysAgo(sentDaysAgo, from),
      followup_count: followups,
      last_followup_at: lastFollowupDaysAgo === null ? null : daysAgo(lastFollowupDaysAgo, from),
      lost_reason: null,
    },
  ]);
  fake.db.seed("construction.quote_items", [{ quote_id: q!.id, description: "Udskiftning af tag", fixed_price: price }]);
  return q!.id as string;
}

const allQuoteIds = (result: Awaited<ReturnType<typeof listPendingFollowups>>) => result.groups.flatMap((g) => g.quotes.map((q) => q.quoteId));

beforeEach(() => {
  fake.db = new FakeDatabase();
  fake.db.seed("organizations", [
    { id: ORG_A, name: "Tømrerfirmaet A", theme: {} },
    { id: ORG_B, name: "Firma B", theme: {} },
  ]);
  fake.sent = [];
  fake.mailboxes = [{ orgId: ORG_A, userId: USER_A }];
  fake.messages = new Map();
  fake.responseReply = "";
  fake.responsePrompts = [];
});

describe("list_pending_followups", () => {
  it("viser kun sendte tilbud, der er mere end 3 dage gamle", async () => {
    const old = seedQuote({ customer: "Gammel", sentDaysAgo: 5 });
    seedQuote({ customer: "Ny", sentDaysAgo: 2 });
    seedQuote({ customer: "Udkast", status: "udkast", sentDaysAgo: null });
    seedQuote({ customer: "Accepteret", status: "accepteret", sentDaysAgo: 10 });
    seedQuote({ customer: "Afvist", status: "afvist", sentDaysAgo: 10 });

    const result = await listPendingFollowups(ORG_A, NOW);
    expect(allQuoteIds(result)).toEqual([old]);
    expect(result.groups[0]!.quotes[0]).toMatchObject({ customer: "Gammel", project: "Tagudskiftning", amountExclVat: 245_000, daysSinceSent: 5, followups: 0 });
  });

  it("grupperer efter antal opfølgninger og ventetid siden seneste opfølgning", async () => {
    const none = seedQuote({ customer: "Ingen", sentDaysAgo: 4 });
    const once = seedQuote({ customer: "Én", sentDaysAgo: 9, followups: 1, lastFollowupDaysAgo: 5 });
    seedQuote({ customer: "Én for nylig", sentDaysAgo: 9, followups: 1, lastFollowupDaysAgo: 2 });
    const twice = seedQuote({ customer: "To", sentDaysAgo: 20, followups: 2, lastFollowupDaysAgo: 8 });
    seedQuote({ customer: "To for nylig", sentDaysAgo: 20, followups: 2, lastFollowupDaysAgo: 6 });
    const three = seedQuote({ customer: "Tre", sentDaysAgo: 30, followups: 3, lastFollowupDaysAgo: 10 });

    const result = await listPendingFollowups(ORG_A, NOW);
    expect(result.groups.map((g) => [g.label, g.quotes.map((q) => q.quoteId)])).toEqual([
      ["Ingen opfølgning endnu", [none]],
      ["Fulgt op én gang", [once]],
      ["Fulgt op to gange", [twice]],
    ]);
    expect(result.awaitingReply).toEqual([expect.objectContaining({ quoteId: three, note: "3 opfølgninger sendt, afventer svar" })]);
  });
});

describe("send_quote_followup", () => {
  it("sender mailen, tæller followup_count op, sætter last_followup_at og logger opfølgningen", async () => {
    const quoteId = seedQuote({ sentDaysAgo: 5 }, new Date());
    const result = await sendQuoteFollowup(ORG_A, "token", { quote_id: quoteId });

    expect(result).toMatchObject({ sent: true, followupNumber: 1, followupCount: 1, message: "Opfølgning 1 sendt til kontakt@hansenbyg.dk" });
    expect(fake.sent).toEqual([expect.objectContaining({ to: ["kontakt@hansenbyg.dk"], subject: "Opfølgning på tilbud: Tagudskiftning — Hansen Byg" })]);
    const state = await getFollowupState(ORG_A, quoteId);
    expect(state).toMatchObject({ followupCount: 1, status: "sendt" });
    expect(Date.now() - new Date(state!.lastFollowupAt!).getTime()).toBeLessThan(5_000);
    expect(fake.db.rows("construction.quote_followups")).toEqual([
      expect.objectContaining({ org_id: ORG_A, quote_id: quoteId, followup_number: 1, method: "email", message_preview: expect.stringContaining("Kære Peter Hansen") }),
    ]);
  });

  it("afviser tilbud, der ikke er sendt", async () => {
    for (const status of ["udkast", "accepteret", "afvist"]) {
      const quoteId = seedQuote({ status, sentDaysAgo: status === "udkast" ? null : 5 });
      await expect(sendQuoteFollowup(ORG_A, "token", { quote_id: quoteId })).rejects.toThrow("Der kan kun følges op på sendte tilbud");
    }
    expect(fake.sent).toHaveLength(0);
  });

  it("afviser efter 3 opfølgninger", async () => {
    const quoteId = seedQuote({ followups: 3, lastFollowupDaysAgo: 10 });
    await expect(sendQuoteFollowup(ORG_A, "token", { quote_id: quoteId })).rejects.toThrow("allerede sendt 3 opfølgninger");
    expect(fake.sent).toHaveLength(0);
  });

  it("vælger tone og tekst efter opfølgningens nummer", async () => {
    const sentAt = "2026-11-01T10:00:00Z";
    const tones = [];
    for (const followups of [0, 1, 2]) {
      const quoteId = seedQuote({ followups });
      fake.db.rows("construction.quotes").find((q) => q.id === quoteId)!.sent_at = sentAt;
      tones.push(await buildFollowupEmail(ORG_A, { quote_id: quoteId }));
    }
    expect(tones.map((m) => [m.followupNumber, m.tone])).toEqual([[1, "mild"], [2, "direkte"], [3, "sidste"]]);
    expect(tones[0]!.body).toContain("om I har haft mulighed for at gennemgå vores tilbud på Udskiftning af tag af 1. november 2026.");
    expect(tones[1]!.body).toContain("Skal vi kigge forbi og gennemgå tilbuddet?");
    // Gyldighed: 30 dage efter afsendelsen (organisationens standard, som i PDF'en).
    expect(tones[2]!.body).toContain("Vores tilbud på Udskiftning af tag er gældende til 1. december 2026.");
    expect(tones.every((m) => m.body.startsWith("Kære Peter Hansen,") && m.body.endsWith("Tømrerfirmaet A"))).toBe(true);
  });

  it("bruger custom_message som tekst", async () => {
    const quoteId = seedQuote();
    expect((await buildFollowupEmail(ORG_A, { quote_id: quoteId, custom_message: "Hej Peter, har du set tilbuddet?" })).body).toBe("Hej Peter, har du set tilbuddet?");
  });
});

describe("mark_quote_lost", () => {
  it("sætter status til afvist, gemmer årsagen og markerer sagen som tabt, når den ikke har andre åbne tilbud", async () => {
    const quoteId = seedQuote();
    const result = await markQuoteLostTool(ORG_A, { quote_id: quoteId, reason: "valgte anden leverandør" });
    expect(result).toMatchObject({
      status: "afvist",
      lostReason: "valgte anden leverandør",
      projectLost: true,
      message: "Tilbuddet til Hansen Byg er markeret som tabt. Årsag: valgte anden leverandør. Sagen er også markeret som tabt.",
    });
    expect(fake.db.rows("construction.quotes")[0]).toMatchObject({ status: "afvist", lost_reason: "valgte anden leverandør" });
    expect(fake.db.rows("construction.projects")[0]).toMatchObject({ status: "annulleret" });
  });

  it("afviser et accepteret tilbud", async () => {
    const quoteId = seedQuote({ status: "accepteret" });
    await expect(markQuoteLostTool(ORG_A, { quote_id: quoteId })).rejects.toThrow("Tilbuddet er accepteret");
    expect(fake.db.rows("construction.quotes")[0]!.status).toBe("accepteret");
  });
});

describe("kundesvar i indbakken", () => {
  const reply = (id: string, fromEmail: string, body: string): ReceivedMessage => ({
    id,
    subject: "Sv: Tilbud: Tagudskiftning — Hansen Byg",
    fromEmail,
    fromName: "Peter Hansen",
    receivedAt: new Date().toISOString(),
    body,
  });

  it("kobler svaret til kundens nyeste sendte tilbud og sender tilbuddet med i klassificeringen", async () => {
    seedQuote({ sentDaysAgo: 20, price: 100_000 }, new Date());
    const newer = seedQuote({ sentDaysAgo: 5, price: 245_000 }, new Date());
    seedQuote({ customer: "Fjord Rådgivning", email: "info@fjord.dk" }, new Date());
    fake.messages.set(USER_A, [reply("r-1", "Kontakt@HansenByg.dk", "Hvornår kan I starte?")]);
    fake.responseReply = '{"response_type": "question", "confidence": 0.9, "summary": "Spørger om opstart", "lost_reason": null}';

    await scanAllInboxes();
    const [item] = await listInboxItems(ORG_A, { classification: "quote_response" });
    expect(item).toMatchObject({ quoteId: newer, processed: false, parsedData: { response_type: "question", summary: "Spørger om opstart" } });
    expect(fake.responsePrompts[0]).toContain("Tilbud: Tagudskiftning — Udskiftning af tag — 245.000 kr.");
    expect(fake.responsePrompts[0]).toContain("Kundens svar: Hvornår kan I starte?");
    // Et spørgsmål ændrer intet, men venter på brugeren i opfølgningslisten.
    expect(fake.db.rows("construction.quotes").map((q) => q.status)).toEqual(["sendt", "sendt", "sendt"]);
    const pending = await listPendingFollowups(ORG_A);
    expect(pending.customerResponsesToHandle).toEqual([expect.objectContaining({ quoteId: newer, customer: "Hansen Byg", responseType: "question" })]);
  });

  it("accept sætter tilbuddet til accepteret, stempler accepted_at og registrerer svaret", async () => {
    const quoteId = seedQuote({}, new Date());
    fake.messages.set(USER_A, [reply("r-2", "kontakt@hansenbyg.dk", "Det lyder godt, vi siger ja tak.")]);
    fake.responseReply = '{"response_type": "accepted", "confidence": 0.95, "summary": "Kunden accepterer", "lost_reason": null}';

    expect(await scanAllInboxes()).toMatchObject({ quote_responses: 1, quotes_accepted: 1 });
    expect(fake.db.rows("construction.quotes")[0]).toMatchObject({ status: "accepteret", accepted_at: expect.any(String) });
    expect(fake.db.rows("construction.projects")[0]).toMatchObject({ status: "accepteret" });
    const [item] = await listInboxItems(ORG_A, { classification: "quote_response" });
    expect(item).toMatchObject({ quoteId, processed: true });
    expect((await listPendingFollowups(ORG_A)).automaticallyRegistered).toEqual([expect.objectContaining({ responseType: "accepted", customer: "Hansen Byg" })]);
  });

  it("afslag sætter tilbuddet til afvist med årsagen", async () => {
    seedQuote({}, new Date());
    fake.messages.set(USER_A, [reply("r-3", "kontakt@hansenbyg.dk", "Vi har valgt en anden.")]);
    fake.responseReply = '{"response_type": "rejected", "confidence": 0.92, "summary": "Har valgt en anden", "lost_reason": "valgte anden leverandør"}';

    expect(await scanAllInboxes()).toMatchObject({ quotes_rejected: 1 });
    expect(fake.db.rows("construction.quotes")[0]).toMatchObject({ status: "afvist", lost_reason: "valgte anden leverandør" });
  });

  it("ved confidence under 0.9 gemmes klassificeringen, men tilbuddet ændres ikke, og svaret venter på brugeren", async () => {
    const quoteId = seedQuote({}, new Date());
    fake.messages.set(USER_A, [reply("r-6", "kontakt@hansenbyg.dk", "Det ser fint ud, vi vender tilbage.")]);
    fake.responseReply = '{"response_type": "accepted", "confidence": 0.89, "summary": "Positiv, men uklart om accept", "lost_reason": null}';

    expect(await scanAllInboxes()).toMatchObject({ quote_responses: 1, quotes_accepted: 0 });
    expect(fake.db.rows("construction.quotes")[0]!.status).toBe("sendt");
    expect(fake.db.rows("construction.quotes")[0]!.accepted_at).toBeUndefined();
    const [item] = await listInboxItems(ORG_A, { classification: "quote_response" });
    expect(item).toMatchObject({ quoteId, processed: false, parsedData: { response_type: "accepted", confidence: 0.89 } });
    expect((await listPendingFollowups(ORG_A)).customerResponsesToHandle).toEqual([expect.objectContaining({ quoteId, responseType: "accepted", confidence: 0.89 })]);
  });

  it("uden confidence i svaret ændres tilbuddet ikke", async () => {
    seedQuote({}, new Date());
    fake.messages.set(USER_A, [reply("r-7", "kontakt@hansenbyg.dk", "Vi har valgt en anden.")]);
    fake.responseReply = '{"response_type": "rejected", "summary": "Har valgt en anden", "lost_reason": "valgte anden"}';

    expect(await scanAllInboxes()).toMatchObject({ quotes_rejected: 0 });
    expect(fake.db.rows("construction.quotes")[0]).toMatchObject({ status: "sendt", lost_reason: null });
  });

  it("et svar fra en ukendt afsender kobles ikke og klassificeres ikke", async () => {
    seedQuote({}, new Date());
    fake.messages.set(USER_A, [reply("r-4", "ukendt@example.dk", "Ja tak.")]);
    await scanAllInboxes();
    expect(fake.responsePrompts).toHaveLength(0);
    expect((await listInboxItems(ORG_A, { classification: "quote_response" }))[0]).toMatchObject({ quoteId: null, processed: false, parsedData: null });
    expect(fake.db.rows("construction.quotes")[0]!.status).toBe("sendt");
  });
});

describe("org-isolation", () => {
  it("org A ser, følger op på og markerer ikke org B's tilbud", async () => {
    const quoteB = seedQuote({ org: ORG_B });
    expect(allQuoteIds(await listPendingFollowups(ORG_A, NOW))).toEqual([]);
    expect(allQuoteIds(await listPendingFollowups(ORG_B, NOW))).toEqual([quoteB]);
    await expect(sendQuoteFollowup(ORG_A, "token", { quote_id: quoteB })).rejects.toThrow("Tilbuddet findes ikke.");
    await expect(markQuoteLostTool(ORG_A, { quote_id: quoteB })).rejects.toThrow("Tilbuddet findes ikke.");
    expect(fake.sent).toHaveLength(0);
    expect(fake.db.rows("construction.quotes")[0]).toMatchObject({ status: "sendt", followup_count: 0 });
  });

  it("et svar i org A's indbakke ændrer ikke org B's tilbud fra samme kunde-email", async () => {
    seedQuote({ org: ORG_B }, new Date());
    fake.messages.set(USER_A, [{ id: "r-5", subject: "Sv: Tilbud", fromEmail: "kontakt@hansenbyg.dk", fromName: null, receivedAt: new Date().toISOString(), body: "Ja tak." }]);
    fake.responseReply = '{"response_type": "accepted", "confidence": 0.95, "summary": "Ja", "lost_reason": null}';
    await scanAllInboxes();
    expect(fake.db.rows("construction.quotes")[0]!.status).toBe("sendt");
    expect((await listInboxItems(ORG_A, { classification: "quote_response" }))[0]).toMatchObject({ quoteId: null });
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";
import type { ReceivedMessage } from "../connectors/microsoft/mail.js";
import type { User } from "../db/users.js";

// Salgsagentens trin 3-5 (jobs/sales-pipeline.ts) gennem det samlede job: kundesvar, opfølgning på ubesvarede tilbud og
// betalingspåmindelser. Databasen er in-memory; Outlook og Claude er mocket. Claude-svarene er faste, så testene dækker,
// hvilke tilbud der følges op, tællingen af followup_count og godkendelsesreglen: intet sendes før godkendelsen.

const fake = vi.hoisted(() => ({
  db: null as unknown as FakeDatabase,
  sent: [] as { token: string; args: { to: string[]; subject: string; body: string } }[],
  mailboxes: [] as { orgId: string; userId: string }[],
  messages: new Map<string, ReceivedMessage[]>(),
  classification: "",
  responseReply: "",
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
  sendMessage: async (token: string, args: (typeof fake.sent)[number]["args"]) => {
    fake.sent.push({ token, args });
    return `Sendt til ${args.to.join(", ")}`;
  },
}));

const client = vi.hoisted(() => ({
  messages: {
    create: async ({ messages }: { messages: { content: string }[] }) => {
      const prompt = messages[0]!.content;
      fake.prompts.push(prompt);
      let text = fake.classification;
      if (prompt.includes("En kunde har svaret på et tilbud. Klassificér svaret")) text = fake.responseReply;
      else if (prompt.includes("Kunden har ikke svaret på vores tilbud")) text = '{"body": "Kære Peter,\\n\\nJeg vil lige høre, om I har haft tid til at kigge på tilbuddet.\\n\\nMed venlig hilsen\\nTømrerfirmaet A"}';
      else if (prompt.includes("En kunde har svaret på vores tilbud")) text = '{"body": "Kære Peter,\\n\\nGod idé. Vi bruger Velux.\\n\\nMed venlig hilsen\\nTømrerfirmaet A"}';
      else if (prompt.includes("En kunde har svaret på en mail fra os")) text = '{"body": "Kære Mette,\\n\\nTak for din mail. Vi vender tilbage.\\n\\nMed venlig hilsen\\nTømrerfirmaet A"}';
      else if (prompt.includes("En kunde har ikke betalt en faktura")) text = '{"body": "Kære Hansen Byg,\\n\\nVi har endnu ikke modtaget betaling.\\n\\nMed venlig hilsen\\nTømrerfirmaet A"}';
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

const { scanAllInboxes } = await import("../jobs/inbox-scan.js");
const { holdOpenUntil } = await import("../jobs/sales-pipeline.js");
const { followupDue } = await import("../connectors/inbox/followups.js");
const { listAgentActions } = await import("../db/agent-actions.js");
const { approveAgentAction, rejectAgentActionById } = await import("../connectors/inbox/agent-actions.js");
const { getFollowupState } = await import("../db/quote-followups.js");
const { getProject } = await import("../db/projects.js");

const ORG_A = "00000000-0000-0000-0000-00000000000a";
const MAILBOX = "mester@firma-a.dk";
const APPROVER = { id: "u1", email: "kontor@firma-a.dk" } as User;
const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS - 60_000).toISOString();
const dateDaysAgo = (days: number) => new Date(Date.now() - days * DAY_MS).toISOString().slice(0, 10);

function seedQuote({ customer = "Hansen Byg", email = "peter@hansenbyg.dk", sentDaysAgo = 5, followups = 0, lastFollowupDaysAgo = null as number | null, status = "sendt" } = {}) {
  const [c] = fake.db.seed("construction.customers", [{ org_id: ORG_A, name: customer, contact_person: "Peter Hansen", email }]);
  const [p] = fake.db.seed("construction.projects", [{ org_id: ORG_A, customer_id: c!.id, title: `Tagudskiftning, ${customer}`, type: "tagudskiftning", status: "tilbud_sendt" }]);
  const [q] = fake.db.seed("construction.quotes", [
    {
      org_id: ORG_A,
      project_id: p!.id,
      version: 1,
      status,
      total_amount: 210_000,
      sent_at: daysAgo(sentDaysAgo),
      followup_count: followups,
      last_followup_at: lastFollowupDaysAgo === null ? null : daysAgo(lastFollowupDaysAgo),
      lost_reason: null,
    },
  ]);
  fake.db.seed("construction.quote_items", [{ quote_id: q!.id, description: "Udskiftning af tag", fixed_price: 210_000 }]);
  return { quoteId: q!.id as string, projectId: p!.id as string };
}

const pending = async (type?: string) => (await listAgentActions(ORG_A, { status: "pending_approval" })).filter((a) => !type || a.actionType === type);

beforeEach(() => {
  fake.db = new FakeDatabase();
  fake.db.seed("organizations", [{ id: ORG_A, name: "Tømrerfirmaet A", theme: {} }]);
  fake.sent = [];
  fake.mailboxes = [{ orgId: ORG_A, userId: MAILBOX }];
  fake.messages = new Map();
  fake.classification = '{"classification": "other", "confidence": 0.9, "reason": "andet"}';
  fake.responseReply = "";
  fake.prompts = [];
});

describe("followupDue", () => {
  const state = (sentDaysAgo: number, followupCount = 0, lastFollowupDaysAgo: number | null = null) => ({
    status: "sendt",
    sentAt: daysAgo(sentDaysAgo),
    followupCount,
    lastFollowupAt: lastFollowupDaysAgo === null ? null : daysAgo(lastFollowupDaysAgo),
  });

  it("følger første gang op efter 3 dage", () => {
    expect(followupDue(state(2))).toBeNull();
    expect(followupDue(state(3))).toEqual({ kind: "followup", number: 1 });
  });

  it("følger anden gang op efter 7 dage, men tidligst 3 dage efter første opfølgning", () => {
    expect(followupDue(state(6, 1, 3))).toBeNull();
    expect(followupDue(state(7, 1, 4))).toEqual({ kind: "followup", number: 2 });
    expect(followupDue(state(8, 1, 1))).toBeNull();
  });

  it("markerer som tabt efter 14 dage og to opfølgninger", () => {
    expect(followupDue(state(13, 2, 5))).toBeNull();
    expect(followupDue(state(14, 2, 5))).toEqual({ kind: "lost" });
    expect(followupDue(state(20, 2, 1))).toBeNull();
  });

  it("ser kun på sendte tilbud", () => {
    expect(followupDue({ ...state(10), status: "accepteret" })).toBeNull();
    expect(followupDue({ ...state(10), sentAt: null })).toBeNull();
  });
});

describe("opfølgning i salgsagentens kørsel", () => {
  it("skriver kun opfølgninger ved fuld kørsel, til de tilbud der skal følges op, uden at sende noget", async () => {
    const due = seedQuote({ customer: "Gammel", sentDaysAgo: 4 });
    seedQuote({ customer: "Ny", sentDaysAgo: 1 });
    seedQuote({ customer: "Udkast", status: "udkast", sentDaysAgo: 10 });

    expect(await scanAllInboxes()).toMatchObject({ followups_drafted: 0 });
    expect(await pending("followup")).toHaveLength(0);

    expect(await scanAllInboxes({ full: true })).toMatchObject({ followups_drafted: 1, pending_actions: 1 });
    const [action] = await pending("followup");
    expect(action).toMatchObject({ relatedIds: { quote_id: due.quoteId }, draft: { to: "peter@hansenbyg.dk", followupNumber: 1 } });
    expect(action!.draft.body).toContain("haft tid til at kigge på tilbuddet");
    expect(fake.sent).toHaveLength(0);
    expect((await getFollowupState(ORG_A, due.quoteId))?.followupCount).toBe(0);

    // Konteksten til Claude: kunde, linjer og total.
    const prompt = fake.prompts.find((p) => p.includes("Kunden har ikke svaret"))!;
    expect(prompt).toContain("Gammel");
    expect(prompt).toContain("Udskiftning af tag: 210.000 kr.");
  });

  it("forbereder ikke samme opfølgning to gange", async () => {
    seedQuote({ sentDaysAgo: 4 });
    await scanAllInboxes({ full: true });
    expect(await scanAllInboxes({ full: true })).toMatchObject({ followups_drafted: 0 });
    expect(await pending("followup")).toHaveLength(1);
  });

  it("tæller followup_count op, når opfølgningen godkendes og sendes, og næste opfølgning er nummer 2", async () => {
    const { quoteId } = seedQuote({ sentDaysAgo: 4 });
    await scanAllInboxes({ full: true });
    const [first] = await pending("followup");
    await approveAgentAction(APPROVER, ORG_A, first!.id);

    expect(fake.sent).toMatchObject([{ token: `token:${APPROVER.email}`, args: { to: ["peter@hansenbyg.dk"], body: first!.draft.body } }]);
    const state = await getFollowupState(ORG_A, quoteId);
    expect(state).toMatchObject({ followupCount: 1 });
    expect(state!.lastFollowupAt).not.toBeNull();
    expect(fake.db.rows("construction.quote_followups")).toMatchObject([{ quote_id: quoteId, followup_number: 1 }]);

    // Samme dag: ingen ny opfølgning. Fire dage senere og 8 dage efter afsendelsen: den anden.
    expect(await scanAllInboxes({ full: true })).toMatchObject({ followups_drafted: 0 });
    expect(await scanAllInboxes({ full: true, now: new Date(Date.now() + 4 * DAY_MS) })).toMatchObject({ followups_drafted: 1 });
    const [second] = await pending("followup");
    expect(second!.draft.followupNumber).toBe(2);
    expect(fake.prompts.at(-1)).toContain("holder tilbuddet åbent til fredag");
  });

  it("forbereder ikke en opfølgning igen, som brugeren har afvist", async () => {
    seedQuote({ sentDaysAgo: 4 });
    await scanAllInboxes({ full: true });
    const [action] = await pending("followup");
    await rejectAgentActionById(APPROVER, ORG_A, action!.id, "Har ringet til kunden");
    expect(await scanAllInboxes({ full: true })).toMatchObject({ followups_drafted: 0 });
    expect(fake.sent).toHaveLength(0);
  });

  it("markerer tilbud og sag som tabt efter 14 dage og to opfølgninger, uden mail", async () => {
    const { quoteId, projectId } = seedQuote({ sentDaysAgo: 15, followups: 2, lastFollowupDaysAgo: 6 });
    expect(await scanAllInboxes({ full: true })).toMatchObject({ quotes_lost: 1, followups_drafted: 0, pending_actions: 0 });

    expect(await getFollowupState(ORG_A, quoteId)).toMatchObject({ status: "afvist", lostReason: "Intet svar efter to opfølgninger" });
    expect((await getProject(ORG_A, projectId))?.status).toBe("annulleret");
    const [notice] = await listAgentActions(ORG_A);
    expect(notice).toMatchObject({ actionType: "status_update", status: "approved", approvedBy: "salgsagent" });
    expect(fake.sent).toHaveLength(0);
    await expect(approveAgentAction(APPROVER, ORG_A, notice!.id)).rejects.toMatchObject({ status: 409 });
  });

  it("holder tilbuddet åbent til en fredag mindst tre dage frem", () => {
    const monday = new Date("2026-11-09T07:00:00Z");
    expect(holdOpenUntil(monday).toISOString().slice(0, 10)).toBe("2026-11-13");
    const wednesday = new Date("2026-11-11T07:00:00Z");
    expect(holdOpenUntil(wednesday).toISOString().slice(0, 10)).toBe("2026-11-20");
  });
});

describe("kundesvar i salgsagentens kørsel", () => {
  function reply(id: string, body: string): ReceivedMessage {
    return { id, subject: "Re: Tilbud: Tagudskiftning", fromEmail: "peter@hansenbyg.dk", fromName: "Peter Hansen", receivedAt: new Date().toISOString(), body } as ReceivedMessage;
  }

  it("skriver et svar-udkast på et spørgsmål, som venter på godkendelse", async () => {
    const { quoteId } = seedQuote();
    fake.classification = '{"classification": "quote_response", "confidence": 0.9, "reason": "Svar"}';
    fake.responseReply = '{"response_type": "question", "confidence": 0.9, "summary": "Spørger til ovenlysvinduer", "lost_reason": null}';
    fake.messages.set(MAILBOX, [reply("r1", "Kan I også sætte ovenlysvinduer i?")]);

    expect(await scanAllInboxes()).toMatchObject({ quote_responses: 1, answers_drafted: 1, pending_actions: 1 });
    const [action] = await pending("reply_to_question");
    expect(action).toMatchObject({ relatedIds: { quote_id: quoteId }, draft: { to: "peter@hansenbyg.dk", subject: "Re: Tilbud: Tagudskiftning", responseType: "question" } });
    expect(fake.sent).toHaveLength(0);

    await approveAgentAction(APPROVER, ORG_A, action!.id);
    expect(fake.sent).toMatchObject([{ args: { subject: "Re: Tilbud: Tagudskiftning" } }]);
  });

  it("accept sætter sagen til accepteret og giver en notifikation uden godkendelse", async () => {
    const { projectId } = seedQuote();
    fake.classification = '{"classification": "quote_response", "confidence": 0.9, "reason": "Svar"}';
    fake.responseReply = '{"response_type": "accepted", "confidence": 0.95, "summary": "Accepterer", "lost_reason": null}';
    fake.messages.set(MAILBOX, [reply("r2", "Vi siger ja tak.")]);

    expect(await scanAllInboxes()).toMatchObject({ quotes_accepted: 1, pending_actions: 0 });
    expect((await getProject(ORG_A, projectId))?.status).toBe("accepteret");
    expect(await listAgentActions(ORG_A)).toMatchObject([{ actionType: "status_update", status: "approved" }]);
    expect(await pending()).toHaveLength(0);
  });

  it("en accept, agenten ikke er sikker på, får et svar-udkast; godkendelsen sender svaret og registrerer accepten", async () => {
    const { quoteId, projectId } = seedQuote();
    fake.classification = '{"classification": "quote_response", "confidence": 0.9, "reason": "Svar"}';
    fake.responseReply = '{"response_type": "accepted", "confidence": 0.6, "summary": "Lyder som et ja", "lost_reason": null}';
    fake.messages.set(MAILBOX, [reply("r3", "Det lyder fint, vi tager den.")]);

    expect(await scanAllInboxes()).toMatchObject({ quotes_accepted: 0, answers_drafted: 1, pending_actions: 1 });
    expect((await getFollowupState(ORG_A, quoteId))?.status).toBe("sendt");
    const [action] = await pending("reply_to_question");
    expect(action).toMatchObject({ relatedIds: { quote_id: quoteId }, draft: { to: "peter@hansenbyg.dk", responseType: "accepted", decision: "accepted" } });
    expect(fake.prompts.at(-1)).toContain("ser ud til at acceptere det");

    const result = await approveAgentAction(APPROVER, ORG_A, action!.id);
    expect(result).toMatchObject({ quoteStatus: "accepteret" });
    expect(fake.sent).toHaveLength(1);
    expect((await getFollowupState(ORG_A, quoteId))?.status).toBe("accepteret");
    expect((await getProject(ORG_A, projectId))?.status).toBe("accepteret");
    expect(fake.db.rows("inbox_items")[0]?.processed).toBe(true);
  });

  it("uklare svar og svar uden et tilbud at koble til får også et svar-udkast, uden afgørelse", async () => {
    seedQuote();
    fake.classification = '{"classification": "quote_response", "confidence": 0.9, "reason": "Svar"}';
    fake.responseReply = '{"response_type": "unclear", "confidence": 0.5, "summary": "Uklart", "lost_reason": null}';
    const stranger = { ...reply("r5", "Hvornår kommer I?"), fromEmail: "mette@example.dk", fromName: "Mette" } as ReceivedMessage;
    fake.messages.set(MAILBOX, [reply("r4", "Hmm, lad os se."), stranger]);

    expect(await scanAllInboxes()).toMatchObject({ quote_responses: 2, answers_drafted: 2 });
    const drafts = await pending("reply_to_question");
    const unclear = drafts.find((a) => a.draft.to === "peter@hansenbyg.dk");
    const unlinked = drafts.find((a) => a.draft.to === "mette@example.dk");
    expect(unclear?.draft).toMatchObject({ responseType: "unclear" });
    expect(unclear?.draft.decision).toBeUndefined();
    expect(unlinked?.relatedIds).toEqual({ lead_id: expect.any(String) });
    expect(unlinked?.draft.body).toContain("Vi vender tilbage");
  });

  it("med svar slået fra skrives intet udkast til et spørgsmål", async () => {
    fake.db.rows("organizations")[0]!.agent_settings = { tasks: { replies: false } };
    seedQuote();
    fake.classification = '{"classification": "quote_response", "confidence": 0.9, "reason": "Svar"}';
    fake.responseReply = '{"response_type": "question", "confidence": 0.9, "summary": "Spørgsmål", "lost_reason": null}';
    fake.messages.set(MAILBOX, [reply("r6", "Kan I komme i uge 3?")]);
    expect(await scanAllInboxes()).toMatchObject({ quote_responses: 1, answers_drafted: 0 });
    expect(await pending()).toHaveLength(0);
  });

  it("tager kundesvar fra tidligere kørsler, som agenten aldrig har behandlet, men ikke dem, hvis udkast er afvist", async () => {
    const { quoteId } = seedQuote();
    const [untouched, rejected] = fake.db.seed("inbox_items", [
      { org_id: ORG_A, outlook_message_id: "gammel-1", classification: "quote_response", from_name: "Peter Hansen", from_email: "peter@hansenbyg.dk", subject: "Re: Tilbud", body_preview: "Vi siger ja.", parsed_data: { response_type: "accepted", confidence: 0.7, summary: "Ja", lost_reason: null }, quote_id: quoteId, processed: false },
      { org_id: ORG_A, outlook_message_id: "gammel-2", classification: "quote_response", from_name: "Peter Hansen", from_email: "peter@hansenbyg.dk", subject: "Re: Tilbud", body_preview: "Spørgsmål", quote_id: quoteId, processed: false },
    ]);
    fake.db.seed("agent_actions", [{ org_id: ORG_A, mailbox_user: MAILBOX, inbox_item_id: rejected!.id, action_type: "reply_to_question", status: "rejected", related_ids: {}, draft_content: { to: "peter@hansenbyg.dk", subject: "Re", body: "…" } }]);

    expect(await scanAllInboxes()).toMatchObject({ answers_drafted: 1 });
    const [action] = await pending("reply_to_question");
    expect(action).toMatchObject({ inboxItemId: untouched!.id, draft: { decision: "accepted" } });
    // Næste kørsel laver ikke et udkast mere.
    expect(await scanAllInboxes()).toMatchObject({ answers_drafted: 0 });
  });

  it("en registreret accept, hvis mail er sat tilbage til ventende, får en tak som udkast uden ny registrering", async () => {
    const { quoteId } = seedQuote({ status: "accepteret" });
    const [item] = fake.db.seed("inbox_items", [
      { org_id: ORG_A, outlook_message_id: "gammel-accept", classification: "quote_response", from_name: "Peter Hansen", from_email: "peter@hansenbyg.dk", subject: "Re: Tilbud", body_preview: "Vi siger ja tak.", parsed_data: { response_type: "accepted", confidence: 0.95, summary: "Ja", lost_reason: null }, quote_id: quoteId, processed: false },
    ]);
    fake.db.seed("agent_actions", [{ org_id: ORG_A, mailbox_user: MAILBOX, inbox_item_id: item!.id, action_type: "status_update", status: "approved", related_ids: { quote_id: quoteId }, draft_content: { to: "peter@hansenbyg.dk", subject: "Tilbud accepteret", body: "…" } }]);

    expect(await scanAllInboxes()).toMatchObject({ quotes_accepted: 0, answers_drafted: 1 });
    const [action] = await pending("reply_to_question");
    expect(action).toMatchObject({ inboxItemId: item!.id, draft: { responseType: "accepted" } });
    expect(action!.draft.decision).toBeUndefined();
    expect(fake.prompts.at(-1)).toContain("takker for accepten");
  });

  it("afviser brugeren svar-udkastet, er kundesvaret håndteret", async () => {
    seedQuote();
    fake.classification = '{"classification": "quote_response", "confidence": 0.9, "reason": "Svar"}';
    fake.responseReply = '{"response_type": "question", "confidence": 0.9, "summary": "Spørgsmål", "lost_reason": null}';
    fake.messages.set(MAILBOX, [reply("r7", "Kan I også male vinduerne?")]);
    await scanAllInboxes();
    const [action] = await pending("reply_to_question");
    await rejectAgentActionById(APPROVER, ORG_A, action!.id, null);
    expect(fake.db.rows("inbox_items")[0]?.processed).toBe(true);
    expect(fake.sent).toHaveLength(0);
  });
});

describe("betalingspåmindelser", () => {
  function seedInvoice(dueDaysAgo: number, number: string) {
    fake.db.seed("sync.invoices", [
      { org_id: ORG_A, source: "dinero", external_id: number, contact_external_id: "c1", invoice_number: number, status: "Booked", amount: 12_500, currency: "DKK", invoice_date: dateDaysAgo(dueDaysAgo + 14), due_date: dateDaysAgo(dueDaysAgo) },
    ]);
  }

  it("skriver påmindelser for fakturaer 7+ dage over forfald, én gang, kun ved fuld kørsel", async () => {
    fake.db.seed("sync.contacts", [{ org_id: ORG_A, source: "dinero", external_id: "c1", name: "Hansen Byg", email: "bogholderi@hansenbyg.dk" }]);
    seedInvoice(10, "1042");
    seedInvoice(3, "1043");

    expect(await scanAllInboxes()).toMatchObject({ reminders_drafted: 0 });
    expect(await scanAllInboxes({ full: true })).toMatchObject({ reminders_drafted: 1 });
    const [action] = await pending("payment_reminder");
    expect(action).toMatchObject({ draft: { to: "bogholderi@hansenbyg.dk", subject: "Påmindelse: faktura 1042", invoice: { number: "1042", amount: 12_500 } } });
    expect(await scanAllInboxes({ full: true })).toMatchObject({ reminders_drafted: 0 });
    expect(fake.sent).toHaveLength(0);
  });
});

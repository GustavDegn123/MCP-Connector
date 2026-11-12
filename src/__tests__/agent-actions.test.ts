import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";
import type { ReceivedMessage } from "../connectors/microsoft/mail.js";
import type { User } from "../db/users.js";

// Indbakke-agentens autonome flow: mail ind → klassificering → processLead → agent-handling, der venter → godkend → mailen sendes.
// Databasen er in-memory; Outlook (hentning og afsendelse), BBR og Claude er mocket. Claude-svarene er faste, så testene dækker
// agentens håndtering af svarene og godkendelsesreglen: intet sendes til kunden før godkendelsen.

const fake = vi.hoisted(() => ({
  db: null as unknown as FakeDatabase,
  sent: [] as { token: string; args: { to: string[]; subject: string; body: string }; attachments: { name: string; contentType: string }[] }[],
  mailboxes: [] as { orgId: string; userId: string }[],
  messages: new Map<string, ReceivedMessage[]>(),
  assessment: "",
  threadAssessment: "",
  // Claudes klassificering af svar ("Re: …"); standard er lead.
  replyClassification: "lead",
  sendFails: false,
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
  sendMessage: async (token: string, args: (typeof fake.sent)[number]["args"], attachments: (typeof fake.sent)[number]["attachments"] = []) => {
    if (fake.sendFails) throw new Error("Graph er nede");
    fake.sent.push({ token, args, attachments });
    return `Sendt til ${args.to.join(", ")}`;
  },
}));

const LEAD = {
  customer_name: "Mette Jensen",
  contact_person: "Mette Jensen",
  contact_email: "mette@example.dk",
  contact_phone: null,
  address: "Skovvej 12, 2500 Valby",
  project_type: "tagudskiftning",
  description: "Nyt tag på parcelhus",
  area_m2: 140,
  urgency: "normal",
  special_requirements: [],
  confidence: 0.9,
};

const client = vi.hoisted(() => ({
  messages: {
    create: async ({ messages }: { messages: { content: string }[] }) => {
      const prompt = messages[0]!.content;
      let text = '{"classification": "lead", "confidence": 0.95, "reason": "Vil have nyt tag"}';
      if (prompt.includes("Klassificér denne indkommende email") && prompt.includes("Emne: Re:")) text = JSON.stringify({ classification: fake.replyClassification, confidence: 0.9, reason: "Svar" });
      if (prompt.includes("Udtræk strukturerede data")) text = JSON.stringify(LEAD);
      if (prompt.includes("Vurdér, om henvendelsen")) text = fake.assessment;
      if (prompt.includes("Samtalen indtil nu")) text = fake.threadAssessment;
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
const { allocateLines } = await import("../jobs/process-lead.js");
const { listAgentActions } = await import("../db/agent-actions.js");
const { agentActionViews, approveAgentAction, editAgentActionDraft, rejectAgentActionById, AgentActionError } = await import("../connectors/inbox/agent-actions.js");
const { getQuoteWithItems } = await import("../db/quotes.js");
const { getProject } = await import("../db/projects.js");
const { getInboxItem } = await import("../db/inbox.js");

const ORG_A = "00000000-0000-0000-0000-00000000000a";
const ORG_B = "00000000-0000-0000-0000-00000000000b";
const MAILBOX = "mester@firma-a.dk";
const APPROVER = { id: "u1", email: "kontor@firma-a.dk" } as User;

const SUFFICIENT = JSON.stringify({
  sufficient: true,
  missing: [],
  reply: null,
  project_type: "tagudskiftning",
  quantity: 140,
  line_items: [
    { description: "Nedrivning og bortskaffelse af eksisterende tag", share: 0.25 },
    { description: "Levering og montering af nyt tag", share: 0.6 },
    { description: "Inddækninger og tagrender", share: 0.15 },
  ],
});

const INSUFFICIENT = JSON.stringify({
  sufficient: false,
  missing: ["Adressen for arbejdet", "Tagets størrelse i m²"],
  reply: "Kære Mette,\n\nTak for din henvendelse. Vil du sende adressen og tagets omtrentlige størrelse?\n\nMed venlig hilsen\nTømrerfirmaet A",
  project_type: null,
  quantity: null,
  line_items: [],
});

function incoming(id = "msg-1"): ReceivedMessage {
  return {
    id,
    fromName: "Mette Jensen",
    fromEmail: "mette@example.dk",
    subject: "Tilbud på nyt tag",
    body: "Hej, vi vil gerne have et tilbud på nyt tag på vores hus på Skovvej 12 i Valby. Taget er ca. 140 m².",
    receivedAt: new Date().toISOString(),
  } as ReceivedMessage;
}

async function scanOne(assessment: string) {
  fake.assessment = assessment;
  fake.messages.set(MAILBOX, [incoming()]);
  const summary = await scanAllInboxes();
  const [action] = await listAgentActions(ORG_A, { status: "pending_approval" });
  return { summary, action: action! };
}

beforeEach(() => {
  fake.db = new FakeDatabase();
  fake.db.seed("organizations", [
    { id: ORG_A, name: "Tømrerfirmaet A", theme: {} },
    { id: ORG_B, name: "Firma B", theme: {} },
  ]);
  fake.db.seed("construction.pricing_rules", [
    { org_id: ORG_A, project_type: "tagudskiftning", unit: "m2", default_price_per_unit: 1500, material_pct: 0.4, labor_pct: 0.5, margin_pct: 0.1 },
  ]);
  fake.sent = [];
  fake.mailboxes = [{ orgId: ORG_A, userId: MAILBOX }];
  fake.messages = new Map();
  fake.sendFails = false;
  fake.replyClassification = "lead";
  // BBR-opslaget i berigelsen må ikke gå på nettet.
  vi.stubGlobal("fetch", async () => {
    throw new Error("intet net i tests");
  });
});

describe("lead med nok information", () => {
  it("opretter kunde, sag og tilbud prissat fra prisreglen og et tilbud, der venter, uden at sende noget", async () => {
    const { summary, action } = await scanOne(SUFFICIENT);
    expect(summary).toMatchObject({ leads: 1, pending_actions: 1, failed: 0 });
    expect(fake.sent).toHaveLength(0);

    expect(action).toMatchObject({ actionType: "quote_send", status: "pending_approval", mailboxUser: MAILBOX });
    expect(action.draft).toMatchObject({ to: "mette@example.dk", totalExclVat: 210_000 });
    expect(action.draft.attachment).toMatch(/\.pdf$/);

    const quote = await getQuoteWithItems(ORG_A, action.relatedIds.quote_id!);
    expect(quote!.quote.status).toBe("udkast");
    // 140 m² × 1.500 kr. fordelt 25/60/15 %.
    expect(quote!.items.map((i) => i.fixedPrice)).toEqual([52_500, 126_000, 31_500]);
    expect((await getProject(ORG_A, action.relatedIds.project_id!))?.status).toBe("ny");
    expect(fake.db.rows("construction.customers")).toMatchObject([{ org_id: ORG_A, email: "mette@example.dk" }]);
    expect((await getInboxItem(ORG_A, action.relatedIds.lead_id!))?.processed).toBe(true);

    const [view] = await agentActionViews(ORG_A, [action]);
    expect(view).toMatchObject({ type: "quote_send", quote: { totalExclVat: 210_000 }, lead: { fromEmail: "mette@example.dk" } });
    expect(view!.quote!.items).toHaveLength(3);
  });

  it("sender tilbuddet med PDF ved godkendelse og markerer tilbud og sag som sendt", async () => {
    const { action } = await scanOne(SUFFICIENT);
    const result = await approveAgentAction(APPROVER, ORG_A, action.id);
    expect(result).toMatchObject({ sent: true, status: "approved", to: "mette@example.dk" });

    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]).toMatchObject({ token: `token:${APPROVER.email}`, args: { to: ["mette@example.dk"], body: action.draft.body } });
    expect(fake.sent[0]!.attachments).toMatchObject([{ contentType: "application/pdf" }]);

    expect((await getQuoteWithItems(ORG_A, action.relatedIds.quote_id!))!.quote.status).toBe("sendt");
    expect((await getProject(ORG_A, action.relatedIds.project_id!))?.status).toBe("tilbud_sendt");
    const [stored] = await listAgentActions(ORG_A);
    expect(stored).toMatchObject({ status: "approved", approvedBy: APPROVER.email });
    expect(fake.db.rows("audit_log")).toMatchObject([{ org_id: ORG_A, action: "quote.send_email", tool_name: "approve_agent_action" }]);
  });

  it("sender aldrig to gange: en godkendt handling kan ikke godkendes igen", async () => {
    const { action } = await scanOne(SUFFICIENT);
    await approveAgentAction(APPROVER, ORG_A, action.id);
    await expect(approveAgentAction(APPROVER, ORG_A, action.id)).rejects.toBeInstanceOf(AgentActionError);
    expect(fake.sent).toHaveLength(1);
  });

  it("lader handlingen vente igen med fejlen, hvis afsendelsen fejler", async () => {
    const { action } = await scanOne(SUFFICIENT);
    fake.sendFails = true;
    await expect(approveAgentAction(APPROVER, ORG_A, action.id)).rejects.toThrow("Graph er nede");
    const [stored] = await listAgentActions(ORG_A);
    expect(stored).toMatchObject({ status: "pending_approval", error: "Graph er nede", approvedBy: null });
    expect((await getQuoteWithItems(ORG_A, action.relatedIds.quote_id!))!.quote.status).toBe("udkast");
  });
});

describe("lead der mangler information", () => {
  it("gemmer et svar-udkast, der venter, og opretter ingen sag", async () => {
    const { summary, action } = await scanOne(INSUFFICIENT);
    expect(summary).toMatchObject({ leads: 1, pending_actions: 1 });
    expect(action).toMatchObject({ actionType: "reply_draft", draft: { to: "mette@example.dk", subject: "Re: Tilbud på nyt tag", missing: ["Adressen for arbejdet", "Tagets størrelse i m²"] } });
    expect(fake.db.rows("construction.projects")).toHaveLength(0);
    expect(fake.sent).toHaveLength(0);
  });

  it("sender svaret ved godkendelse og markerer henvendelsen som håndteret", async () => {
    const { action } = await scanOne(INSUFFICIENT);
    await approveAgentAction(APPROVER, ORG_A, action.id);
    expect(fake.sent).toMatchObject([{ args: { to: ["mette@example.dk"], subject: "Re: Tilbud på nyt tag", body: action.draft.body }, attachments: [] }]);
    expect((await getInboxItem(ORG_A, action.inboxItemId!))?.processed).toBe(true);
  });

  it("afvisning sender intet og gemmer årsagen", async () => {
    const { action } = await scanOne(INSUFFICIENT);
    await rejectAgentActionById(APPROVER, ORG_A, action.id, "Ringer selv til kunden");
    expect(fake.sent).toHaveLength(0);
    const [stored] = await listAgentActions(ORG_A);
    expect(stored).toMatchObject({ status: "rejected", rejectedBy: APPROVER.email, rejectedReason: "Ringer selv til kunden" });
    await expect(approveAgentAction(APPROVER, ORG_A, action.id)).rejects.toBeInstanceOf(AgentActionError);
  });
});

describe("svar i en tråd med en henvendelse", () => {
  // Kundens svar på agentens spørgsmål (samme afsender som henvendelsen).
  const reply = (id: string, body: string): ReceivedMessage =>
    ({ id, fromName: "Mette Jensen", fromEmail: "mette@example.dk", subject: "Re: Tilbud på nyt tag", body, receivedAt: new Date().toISOString() }) as ReceivedMessage;

  const LEAD_DATA = { ...LEAD, address: "Nøjsomhedsvej 9, 4. th.", project_type: "maling og gulvslibning", description: "maling og gulvslibning", area_m2: 80 };
  const COMPLETE = JSON.stringify({
    kind: "complete",
    missing: [],
    reply: null,
    lead: LEAD_DATA,
    project_type: "maling og gulvslibning",
    quantity: 80,
    line_items: [
      { description: "Maling af vægge og lofter, 2 gange", share: 0.6 },
      { description: "Slibning og lakering af gulve", share: 0.4 },
    ],
    estimated_total: 52_000,
    lost_reason: null,
  });

  // Henvendelsen får et svar, der beder om mere; brugeren godkender det, og kunden svarer.
  async function answeredThread(answer: string, { approve = true } = {}) {
    const { action: first } = await scanOne(INSUFFICIENT);
    if (approve) await approveAgentAction(APPROVER, ORG_A, first.id);
    fake.threadAssessment = answer;
    fake.messages.set(MAILBOX, [incoming(), reply("msg-2", "Nøjsomhedsvej 9, 4. th. Maling og gulvslibning. Området er 80 kvm.")]);
    const summary = await scanAllInboxes();
    const answerItem = fake.db.rows("inbox_items").find((r) => r.outlook_message_id === "msg-2")!;
    const pending = await listAgentActions(ORG_A, { status: "pending_approval" });
    return { first, summary, answerItem, pending };
  }

  it("bliver til et tilbud med Claudes prisskøn, når svaret har oplysningerne og der ingen prisregel er", async () => {
    const { first, summary, answerItem, pending } = await answeredThread(COMPLETE);
    expect(summary).toMatchObject({ scanned: 1, quotes_drafted: 1 });
    expect(pending).toHaveLength(1);
    const quote = pending[0]!;
    expect(quote).toMatchObject({
      actionType: "quote_send",
      inboxItemId: answerItem.id,
      relatedIds: { lead_id: first.inboxItemId, previous_action_id: first.id },
      draft: { to: "mette@example.dk", subject: "Tilbud: Maling og gulvslibning, Nøjsomhedsvej 9, 4. th.", totalExclVat: 52_000, priceSource: "ai_estimate", attachment: expect.stringMatching(/\.pdf$/) },
    });
    // Ét kunde- og sagsforløb: sagen har oplysningerne fra hele tråden, og den oprindelige henvendelse er koblet til den.
    const project = await getProject(ORG_A, quote.relatedIds.project_id!);
    expect(project).toMatchObject({ address: "Nøjsomhedsvej 9, 4. th.", squareMeters: 80 });
    expect(fake.db.rows("construction.customers")).toHaveLength(1);
    expect((await getInboxItem(ORG_A, first.inboxItemId!))?.projectId).toBe(project!.id);
    const items = (await getQuoteWithItems(ORG_A, quote.relatedIds.quote_id!))!.items;
    expect(items.map((i) => i.fixedPrice)).toEqual([31_200, 20_800]);
  });

  it("brugeren retter prisen i køen: tilbudslinjerne og tilbudssummen følger med, og mailen sendes med agentens emne", async () => {
    const { pending } = await answeredThread(COMPLETE);
    const quote = pending[0]!;
    const view = await editAgentActionDraft(ORG_A, quote.id, { body: quote.draft.body, totalExclVat: 47_500 });
    expect(view.mail).toMatchObject({ totalExclVat: 47_500, priceSource: "user" });
    expect(view.mail.body).toContain("Tilbudssum: 47.500 kr. ekskl. moms");
    expect(view.quote?.totalExclVat).toBe(47_500);
    expect((await getQuoteWithItems(ORG_A, quote.relatedIds.quote_id!))!.items.map((i) => i.fixedPrice)).toEqual([28_500, 19_000]);

    fake.sent = [];
    await approveAgentAction(APPROVER, ORG_A, quote.id);
    expect(fake.sent).toMatchObject([{ args: { to: ["mette@example.dk"], subject: "Tilbud: Maling og gulvslibning, Nøjsomhedsvej 9, 4. th." }, attachments: [{ contentType: "application/pdf" }] }]);
    expect(fake.sent[0]!.args.body).toContain("47.500");
  });

  it("brugeren retter tilbudslinjerne og emnet: prisen bliver summen, og mailen sendes med det nye emne", async () => {
    const { pending } = await answeredThread(COMPLETE);
    const quote = pending[0]!;
    const before = (await agentActionViews(ORG_A, [quote]))[0]!;
    expect(before.quote).toMatchObject({ linesEditable: true, items: [{ id: expect.any(String), amount: 31_200 }, { id: expect.any(String), amount: 20_800 }] });
    const [first, second] = before.quote!.items;
    const view = await editAgentActionDraft(ORG_A, quote.id, {
      body: quote.draft.body,
      subject: "Tilbud på maling og gulve",
      lines: [
        { id: first!.id, description: "Maling af vægge og lofter", amount: 30_000 },
        { id: second!.id, description: second!.description, amount: 15_000 },
      ],
    });
    expect(view.mail).toMatchObject({ subject: "Tilbud på maling og gulve", totalExclVat: 45_000, priceSource: "user" });
    expect(view.mail.body).toContain("Tilbudssum: 45.000 kr. ekskl. moms");
    expect(view.quote?.items.map((i) => [i.description, i.amount])).toEqual([
      ["Maling af vægge og lofter", 30_000],
      ["Slibning og lakering af gulve", 15_000],
    ]);

    // Linjer, der ikke hører til tilbuddet, afvises; uændrede linjer rører ikke prisen.
    await expect(editAgentActionDraft(ORG_A, quote.id, { body: quote.draft.body, lines: [{ id: "fremmed", description: "x", amount: 1 }] })).rejects.toBeInstanceOf(AgentActionError);
    const same = await editAgentActionDraft(ORG_A, quote.id, { body: view.mail.body, lines: view.quote!.items.map((i) => ({ ...i })) });
    expect(same.mail.totalExclVat).toBe(45_000);

    fake.sent = [];
    await approveAgentAction(APPROVER, ORG_A, quote.id);
    expect(fake.sent[0]!.args).toMatchObject({ subject: "Tilbud på maling og gulve" });
    expect(fake.sent[0]!.args.body).toContain("45.000");
  });

  it("et svar kan få nyt emne, men kun et tilbud kan få nye linjer", async () => {
    const { action } = await scanOne(INSUFFICIENT);
    const view = await editAgentActionDraft(ORG_A, action.id, { body: "Kære Mette,\n\nHvad er adressen?", subject: "Spørgsmål til dit tag" });
    expect(view.mail).toMatchObject({ subject: "Spørgsmål til dit tag", body: "Kære Mette,\n\nHvad er adressen?" });
    await expect(editAgentActionDraft(ORG_A, action.id, { body: "Tekst", lines: [{ id: "x", description: "x", amount: 1 }] })).rejects.toThrow("Kun et tilbud");
  });

  it("bruger prisreglen, når opgavetypen har en", async () => {
    const { pending } = await answeredThread(JSON.stringify({ ...JSON.parse(COMPLETE), project_type: "tagudskiftning", quantity: 140, lead: { ...LEAD_DATA, project_type: "tagudskiftning", area_m2: 140 } }));
    expect(pending[0]!.draft.priceSource).toBe("calculated");
    expect(pending[0]!.draft.totalExclVat).toBeGreaterThan(0);
    expect(pending[0]!.draft.totalExclVat).not.toBe(52_000);
  });

  it("beder om det, der stadig mangler, i samme tråd", async () => {
    const partial = JSON.stringify({ kind: "partial", missing: ["Størrelsen i m²"], reply: "Kære Mette,\n\nTak. Hvor mange m² er det?\n\nMed venlig hilsen\nTømrerfirmaet A", lead: LEAD_DATA });
    const { first, answerItem, pending } = await answeredThread(partial);
    expect(pending).toMatchObject([{ actionType: "reply_draft", inboxItemId: answerItem.id, relatedIds: { lead_id: first.inboxItemId, previous_action_id: first.id }, draft: { missing: ["Størrelsen i m²"], subject: "Re: Tilbud på nyt tag" } }]);
    expect(fake.db.rows("construction.projects")).toHaveLength(0);
  });

  it("svarer på et spørgsmål og lukker henvendelsen, når kunden ikke er interesseret", async () => {
    const question = JSON.stringify({ kind: "question", reply: "Kære Mette,\n\nJa, vi kan starte i uge 48.\n\nMed venlig hilsen\nTømrerfirmaet A", lead: LEAD_DATA });
    expect((await answeredThread(question)).pending).toMatchObject([{ actionType: "reply_to_question", draft: { responseType: "question" } }]);

    fake.db = new FakeDatabase();
    fake.db.seed("organizations", [{ id: ORG_A, name: "Tømrerfirmaet A", theme: {} }]);
    const { answerItem, pending } = await answeredThread(JSON.stringify({ kind: "declined", lead: LEAD_DATA, lost_reason: "Har valgt en anden" }));
    expect(pending).toHaveLength(0);
    const [status] = await listAgentActions(ORG_A, { status: "approved" }).then((all) => all.filter((a) => a.actionType === "status_update"));
    expect(status!.draft.body).toContain("Har valgt en anden");
    expect(answerItem.processed).toBe(true);
  });

  it("genkender svaret, også når Claude ser det som et kundesvar på et tilbud, der ikke findes (\"Re: Tilbud\")", async () => {
    fake.replyClassification = "quote_response";
    const { first, answerItem, pending } = await answeredThread(COMPLETE);
    expect(pending).toMatchObject([{ actionType: "quote_send", relatedIds: { lead_id: first.inboxItemId, previous_action_id: first.id } }]);
    expect(answerItem).toMatchObject({ classification: "lead", processed: true });
  });

  // Kunden har tidligere fået et tilbud, skriver nu om en ny opgave og får agentens spørgsmål. Svaret må ikke kobles til det gamle tilbud.
  async function customerWithOldQuote() {
    const { action: oldQuote } = await scanOne(SUFFICIENT);
    await approveAgentAction(APPROVER, ORG_A, oldQuote.id);
    await new Promise((resolve) => setTimeout(resolve, 5));
    fake.assessment = INSUFFICIENT;
    const inquiry = { ...incoming("msg-new"), subject: "Tilbud", body: "Hej, kan du renovere min lejlighed?" } as ReceivedMessage;
    fake.messages.set(MAILBOX, [incoming(), inquiry]);
    await scanAllInboxes();
    const [question] = await listAgentActions(ORG_A, { status: "pending_approval" });
    await approveAgentAction(APPROVER, ORG_A, question!.id);
    await new Promise((resolve) => setTimeout(resolve, 5));
    return { oldQuote, question: question!, inquiry };
  }

  it("kobler svaret til den nye tråd og ikke til kundens gamle tilbud, når agentens spørgsmål er nyere", async () => {
    const { oldQuote, question, inquiry } = await customerWithOldQuote();
    fake.replyClassification = "quote_response";
    fake.threadAssessment = COMPLETE;
    fake.messages.set(MAILBOX, [incoming(), inquiry, { ...reply("msg-answer", "Nøjsomhedsvej 9, 4. th. Maling og gulvslibning. 80 kvm."), subject: "Re: Tilbud" } as ReceivedMessage]);
    await scanAllInboxes();
    const answer = fake.db.rows("inbox_items").find((r) => r.outlook_message_id === "msg-answer")!;
    expect(answer).toMatchObject({ classification: "lead", processed: true });
    expect(answer.quote_id).not.toBe(oldQuote.relatedIds.quote_id);
    expect(await listAgentActions(ORG_A, { status: "pending_approval" })).toMatchObject([
      { actionType: "quote_send", inboxItemId: answer.id, relatedIds: { lead_id: question.inboxItemId, previous_action_id: question.id } },
    ]);
  });

  it("retter et svar, en tidligere kørsel koblede til kundens gamle tilbud", async () => {
    const { oldQuote, question, inquiry } = await customerWithOldQuote();
    // Som i produktionen: svaret er gemt som kundesvar på det gamle tilbud og ligger ubehandlet.
    const [orphan] = fake.db.seed("inbox_items", [
      { org_id: ORG_A, outlook_message_id: "msg-old", classification: "quote_response", from_email: "mette@example.dk", from_name: "Mette Jensen", subject: "Re: Tilbud", body_preview: "Nøjsomhedsvej 9, 4. th. Maling og gulvslibning. 80 kvm.", received_at: new Date(Date.now() + 1000).toISOString(), processed: false, quote_id: oldQuote.relatedIds.quote_id, parsed_data: { response_type: "question", confidence: 0.85, summary: "", lost_reason: null } },
    ]);
    fake.threadAssessment = COMPLETE;
    fake.messages.set(MAILBOX, [incoming(), inquiry]);
    expect(await scanAllInboxes()).toMatchObject({ scanned: 0, quotes_drafted: 1 });
    expect(await listAgentActions(ORG_A, { status: "pending_approval" })).toMatchObject([{ actionType: "quote_send", inboxItemId: orphan!.id, relatedIds: { lead_id: question.inboxItemId } }]);
    const fixed = fake.db.rows("inbox_items").find((r) => r.id === orphan!.id)!;
    expect(fixed).toMatchObject({ classification: "lead", processed: true });
    expect(fixed.quote_id).not.toBe(oldQuote.relatedIds.quote_id);
  });

  it("tager et svar op, som en tidligere kørsel gemte uden at genkende tråden", async () => {
    const { action: first } = await scanOne(INSUFFICIENT);
    await approveAgentAction(APPROVER, ORG_A, first.id);
    // Som før rettelsen: svaret er gemt som kundesvar uden tilbud og ligger ubehandlet.
    const [orphan] = fake.db.seed("inbox_items", [
      { org_id: ORG_A, outlook_message_id: "msg-old", classification: "quote_response", from_email: "mette@example.dk", from_name: "Mette Jensen", subject: "Re: Tilbud på nyt tag", body_preview: "Nøjsomhedsvej 9, 4. th. Maling og gulvslibning. 80 kvm.", received_at: new Date(Date.now() + 1000).toISOString(), processed: false, quote_id: null, parsed_data: null },
    ]);
    fake.threadAssessment = COMPLETE;
    fake.messages.set(MAILBOX, [incoming()]);
    const summary = await scanAllInboxes();
    expect(summary).toMatchObject({ scanned: 0, quotes_drafted: 1 });
    const pending = await listAgentActions(ORG_A, { status: "pending_approval" });
    expect(pending).toMatchObject([{ actionType: "quote_send", inboxItemId: orphan!.id, relatedIds: { lead_id: first.inboxItemId } }]);
    expect(fake.db.rows("inbox_items").find((r) => r.id === orphan!.id)).toMatchObject({ classification: "lead", processed: true });
    // Næste kørsel laver ikke et tilbud til igen.
    expect(await scanAllInboxes()).toMatchObject({ quotes_drafted: 0 });
  });

  it("behandler mailen som en ny henvendelse, når den ikke hører til tråden eller agentens svar ikke er sendt", async () => {
    const unrelated = await answeredThread(JSON.stringify({ kind: "unrelated" }));
    // Den nye mail får sit eget svar-udkast (fake.assessment er stadig "mangler information"), uden kobling til den første tråd.
    expect(unrelated.pending).toMatchObject([{ actionType: "reply_draft", inboxItemId: unrelated.answerItem.id, relatedIds: { lead_id: unrelated.answerItem.id } }]);
    expect(unrelated.pending[0]!.relatedIds.previous_action_id).toBeUndefined();

    fake.db = new FakeDatabase();
    fake.db.seed("organizations", [{ id: ORG_A, name: "Tømrerfirmaet A", theme: {} }]);
    const unsent = await answeredThread(COMPLETE, { approve: false });
    expect(unsent.pending.map((a) => a.relatedIds.previous_action_id)).toEqual([undefined, undefined]);
  });
});

describe("agentindstillinger", () => {
  // Ny database med organisationens indstillinger; prisreglen fra beforeEach seedes igen.
  const settings = (agent_settings: unknown) => {
    const rules = fake.db.rows("construction.pricing_rules");
    fake.db = new FakeDatabase();
    fake.db.seed("organizations", [
      { id: ORG_A, name: "Tømrerfirmaet A", theme: {}, agent_settings },
      { id: ORG_B, name: "Firma B", theme: {} },
    ]);
    fake.db.seed("construction.pricing_rules", rules);
  };

  it("bruger organisationens signatur i agentens mails", async () => {
    settings({ signature: "Mvh.\nOle, Tømrerfirmaet A\n12 34 56 78" });
    const { action } = await scanOne(INSUFFICIENT);
    expect(action.draft.body.endsWith("Mvh.\nOle, Tømrerfirmaet A\n12 34 56 78")).toBe(true);
    expect(action.draft.body).not.toContain("Med venlig hilsen");
  });

  it("forbereder intet fra nye henvendelser, når trinnet er slået fra; leadet venter ubehandlet", async () => {
    settings({ tasks: { leads: false } });
    const { summary, action } = await scanOne(SUFFICIENT);
    expect(summary).toMatchObject({ leads: 1, quotes_drafted: 0, replies_drafted: 0 });
    expect(action).toBeUndefined();
    expect(fake.db.rows("inbox_items")[0]).toMatchObject({ classification: "lead", processed: false });
  });

  it("springer organisationer med manuel kørsel over i planlagte kørsler, men ikke ved Kør nu", async () => {
    settings({ schedule: "manual" });
    fake.assessment = SUFFICIENT;
    fake.messages.set(MAILBOX, [incoming()]);
    expect(await scanAllInboxes({ scheduled: true })).toMatchObject({ orgs: 0, scanned: 0 });
    expect(await scanAllInboxes()).toMatchObject({ orgs: 1, scanned: 1, quotes_drafted: 1 });
  });
});

describe("organisationer", () => {
  it("kan ikke se eller godkende en anden organisations handlinger", async () => {
    const { action } = await scanOne(SUFFICIENT);
    expect(await listAgentActions(ORG_B)).toHaveLength(0);
    await expect(approveAgentAction(APPROVER, ORG_B, action.id)).rejects.toMatchObject({ status: 404 });
    expect(fake.sent).toHaveLength(0);
  });
});

describe("allocateLines", () => {
  it("fordeler totalen efter andele, så linjerne summer præcist", () => {
    const lines = allocateLines(100_001, [
      { description: "A", share: 1 },
      { description: "B", share: 1 },
      { description: "C", share: 1 },
    ]);
    expect(lines!.reduce((sum, l) => sum + l.fixedPrice!, 0)).toBe(100_001);
  });

  it("giver ingen linjer ved under to poster", () => {
    expect(allocateLines(1000, [{ description: "A", share: 1 }])).toBeUndefined();
  });
});

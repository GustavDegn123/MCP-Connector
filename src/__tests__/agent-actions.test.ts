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
  sendFails: false,
}));

vi.mock("../db/supabase.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/supabase.js")>()),
  supabase: () => fake.db.client(),
  constructionDb: () => fake.db.client("construction"),
  syncDb: () => fake.db.client("sync"),
  listOutlookMailboxes: async () => fake.mailboxes,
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
      if (prompt.includes("Udtræk strukturerede data")) text = JSON.stringify(LEAD);
      if (prompt.includes("Vurdér, om henvendelsen")) text = fake.assessment;
      return { model: "fake", usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: "text", text }] };
    },
  },
}));
vi.mock("../lib/anthropic.js", () => ({ anthropic: () => client }));

const { scanAllInboxes } = await import("../jobs/inbox-scan.js");
const { allocateLines } = await import("../jobs/process-lead.js");
const { listAgentActions } = await import("../db/agent-actions.js");
const { agentActionViews, approveAgentAction, rejectAgentActionById, AgentActionError } = await import("../connectors/inbox/agent-actions.js");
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

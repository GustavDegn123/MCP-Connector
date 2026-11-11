import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import cookieParser from "cookie-parser";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";

// Godkendelser-siden: listen med faner (GET /api/agent-actions/approvals), tallene (…/stats), rettelse af mailens tekst
// (PUT …/:id/draft) og salgsagentens indstillinger (GET /api/agents/sales, PUT /api/agents/sales/settings), plus signaturen og
// kørselsplanen. Databasen er
// in-memory; session og org-opslag er de rigtige.

const fake = vi.hoisted(() => ({ db: null as unknown as FakeDatabase }));
vi.mock("../db/supabase.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/supabase.js")>()),
  supabase: () => fake.db.client(),
  constructionDb: () => fake.db.client("construction"),
  syncDb: () => fake.db.client("sync"),
}));

vi.stubEnv("SESSION_SECRET", "test-secret");

const { agentActionsRouter } = await import("../api/agent-actions.js");
const { inboxAgentRouter } = await import("../api/inbox-agent.js");
const { agentsPageRouter } = await import("../api/agents-page.js");
const { createSessionToken } = await import("../auth/session.js");
const { DEFAULT_AGENT_SETTINGS, getAgentSettings, toAgentSettings } = await import("../db/agent-settings.js");
const { withSignature } = await import("../jobs/agent-common.js");
const { scheduledFor } = await import("../jobs/inbox-scan.js");

const ORG_A = "00000000-0000-0000-0000-00000000000a";
const ORG_B = "00000000-0000-0000-0000-00000000000b";
const USER_A = "kontor@firma-a.dk";
const ADMIN_A = "mester@firma-a.dk";
const USER_B = "kontor@firma-b.dk";

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const DAY = 24 * 60 * 60 * 1000;

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(agentActionsRouter, inboxAgentRouter, agentsPageRouter);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

function api(path: string, user: string | null, init: { method?: string; body?: unknown } = {}) {
  return fetch(`${baseUrl}${path}`, {
    method: init.method ?? "GET",
    headers: { ...(user ? { cookie: `session=${createSessionToken(user)}` } : {}), ...(init.body ? { "Content-Type": "application/json" } : {}) },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
}

function action(org: string, type: string, extra: Record<string, unknown> = {}) {
  return {
    org_id: org,
    mailbox_user: ADMIN_A,
    inbox_item_id: null,
    action_type: type,
    status: "pending_approval",
    related_ids: {},
    draft_content: { to: "kunde@example.dk", subject: `Emne ${type}`, body: "Kære kunde,\n\nTekst\n\nMed venlig hilsen\nFirma A" },
    ...extra,
  };
}

beforeEach(() => {
  fake.db = new FakeDatabase();
  fake.db.seed("organizations", [
    { id: ORG_A, name: "Firma A", theme: {} },
    { id: ORG_B, name: "Firma B", theme: {} },
  ]);
  fake.db.seed("users", [
    { email: USER_A, role: "user", active: true, org_id: ORG_A },
    { email: ADMIN_A, role: "org_admin", active: true, org_id: ORG_A },
    { email: USER_B, role: "user", active: true, org_id: ORG_B },
  ]);
});

describe("GET /api/agent-actions/approvals", () => {
  it("samler alt, der venter, nyeste først, med kategori, resumé og antal pr. fane", async () => {
    const [lead] = fake.db.seed("inbox_items", [{ org_id: ORG_A, outlook_message_id: "m1", classification: "lead", from_name: "Mette Jensen", from_email: "mette@example.dk", subject: "Nyt tag", processed: false }]);
    fake.db.seed("sync.contacts", [{ id: "c1", org_id: ORG_A, source: "economic", external_id: "42", name: "Hansen Byg ApS" }]);
    fake.db.seed("sync.invoices", [{ id: "11111111-1111-1111-1111-111111111111", org_id: ORG_A, source: "economic", external_id: "9001", contact_external_id: "42", invoice_number: "1043", amount: 12_500 }]);
    const invoice = { number: "1043", amount: 12_500, currency: "DKK", dueDate: "2026-10-01", daysOverdue: 9 };
    fake.db.seed("agent_actions", [
      action(ORG_A, "followup", { created_at: ago(3 * DAY), draft_content: { to: "kunde@example.dk", subject: "Opfølgning", body: "…", followupNumber: 2 } }),
      action(ORG_A, "reply_draft", { created_at: ago(2 * DAY), inbox_item_id: lead!.id, related_ids: { lead_id: lead!.id }, draft_content: { to: "mette@example.dk", subject: "Re: Nyt tag", body: "…", missing: ["Adressen"] } }),
      action(ORG_A, "quote_send", { created_at: ago(DAY), draft_content: { to: "kunde@example.dk", subject: "Tilbud", body: "…", totalExclVat: 84_000, priceSource: "ai_estimate" } }),
      action(ORG_A, "payment_reminder", {
        created_at: ago(DAY / 2),
        related_ids: { invoice_id: "11111111-1111-1111-1111-111111111111" },
        draft_content: { to: "bogholderi@hansen.dk", subject: "Påmindelse", body: "…", invoice },
      }),
      action(ORG_A, "reply_to_question", { status: "rejected", rejected_at: ago(1000) }),
      action(ORG_A, "status_update", { status: "approved", approved_by: "salgsagent" }),
      action(ORG_B, "quote_send"),
    ]);

    const res = await api("/api/agent-actions/approvals", USER_A);
    expect(res.status).toBe(200);
    const queue = await res.json();
    expect(queue.counts).toEqual({ all: 4, mail: 1, quote: 2, billing: 1 });
    expect(queue.actions.map((a: { type: string; category: string }) => [a.type, a.category])).toEqual([
      ["payment_reminder", "billing"],
      ["quote_send", "quote"],
      ["reply_draft", "mail"],
      ["followup", "quote"],
    ]);
    const [reminder, quote, reply, followup] = queue.actions;
    expect(reminder).toMatchObject({ customer: "Hansen Byg ApS", summary: expect.stringContaining("Faktura nr. 1043 på 12.500 kr. er 9 dage over forfald") });
    expect(quote.summary).toContain("84.000 kr. ekskl. moms");
    expect(quote.summary).toContain("AI-estimat");
    // Kunden slås op via henvendelsen, og kilden er Outlook; betalingspåmindelsen har fakturaens kunde og regnskabssystemet.
    expect(reply).toMatchObject({ customer: "Mette Jensen", source: "outlook", lead: { subject: "Nyt tag" } });
    expect(reminder.source).toBe("economic");
    expect(reply.summary).toContain("mangler: Adressen");
    expect(followup.summary).toMatch(/^Sidste opfølgning/);
  });

  it("kræver login og viser kun egen organisations handlinger", async () => {
    fake.db.seed("agent_actions", [action(ORG_A, "followup")]);
    expect((await api("/api/agent-actions/approvals", null)).status).toBe(401);
    expect((await (await api("/api/agent-actions/approvals", USER_B)).json()).counts).toEqual({ all: 0, mail: 0, quote: 0, billing: 0 });
  });
});

describe("GET /api/agent-actions/stats", () => {
  it("tæller ventende, godkendt og afvist i dag og sendt denne uge, uden agentens egne statusopdateringer", async () => {
    fake.db.seed("agent_actions", [
      action(ORG_A, "followup"),
      action(ORG_A, "payment_reminder"),
      action(ORG_A, "quote_send", { status: "approved", approved_at: ago(1000), approved_by: USER_A }),
      action(ORG_A, "reply_draft", { status: "rejected", rejected_at: ago(1000), rejected_by: USER_A }),
      action(ORG_A, "followup", { status: "approved", approved_at: ago(9 * DAY), approved_by: USER_A }),
      action(ORG_A, "status_update", { status: "approved", approved_at: ago(1000), approved_by: "salgsagent" }),
      action(ORG_B, "quote_send", { status: "approved", approved_at: ago(1000) }),
    ]);
    const stats = await (await api("/api/agent-actions/stats", USER_A)).json();
    expect(stats).toEqual({ pending: 2, approvedToday: 1, rejectedToday: 1, sentThisWeek: 1 });
  });
});

describe("PUT /api/agent-actions/:id/draft", () => {
  it("retter mailens tekst, mens den venter, og bevarer resten af udkastet", async () => {
    const [pending, approved] = fake.db.seed("agent_actions", [
      action(ORG_A, "quote_send", { draft_content: { to: "kunde@example.dk", subject: "Tilbud", body: "Gammel tekst", attachment: "Tilbud.pdf", totalExclVat: 47_500 } }),
      action(ORG_A, "followup", { status: "approved", approved_at: ago(1000) }),
    ]);
    const res = await api(`/api/agent-actions/${pending!.id}/draft`, USER_A, { method: "PUT", body: { body: "Ny tekst fra mester" } });
    expect(res.status).toBe(200);
    expect((await res.json()).action.mail).toEqual({ to: "kunde@example.dk", subject: "Tilbud", body: "Ny tekst fra mester", attachment: "Tilbud.pdf", totalExclVat: 47_500 });
    expect(fake.db.rows("agent_actions").find((r) => r.id === pending!.id)!.draft_content).toMatchObject({ body: "Ny tekst fra mester" });

    expect((await api(`/api/agent-actions/${approved!.id}/draft`, USER_A, { method: "PUT", body: { body: "For sent" } })).status).toBe(409);
    expect((await api(`/api/agent-actions/${pending!.id}/draft`, USER_A, { method: "PUT", body: { body: "  " } })).status).toBe(400);
    expect((await api(`/api/agent-actions/${pending!.id}/draft`, USER_B, { method: "PUT", body: { body: "Andet firma" } })).status).toBe(404);
  });
});

describe("agentens indstillinger", () => {
  const valid = { tasks: { leads: true, replies: false, followups: true, reminders: false }, schedule: "morning", signature: "Med venlig hilsen\nKim\nFirma A · 12 34 56 78" };

  it("viser standarden, og kun administratorer kan ændre dem", async () => {
    const res = await api("/api/agents/sales", USER_A);
    const detail = await res.json();
    expect(detail.settings.sales).toEqual({ tasks: DEFAULT_AGENT_SETTINGS.tasks, schedule: DEFAULT_AGENT_SETTINGS.schedule, signature: null });
    expect(detail.canEdit).toBe(false);
    expect((await api("/api/agents/sales/settings", USER_A, { method: "PUT", body: valid })).status).toBe(403);

    const saved = await api("/api/agents/sales/settings", ADMIN_A, { method: "PUT", body: valid });
    expect(saved.status).toBe(200);
    expect((await saved.json()).settings.sales).toEqual(valid);
    expect(await getAgentSettings(ORG_A)).toEqual({ ...DEFAULT_AGENT_SETTINGS, ...valid });
    expect(await getAgentSettings(ORG_B)).toEqual(DEFAULT_AGENT_SETTINGS);
    expect((await api("/api/agents/sales/settings", ADMIN_A, { method: "PUT", body: { ...valid, schedule: "hver time" } })).status).toBe(400);
  });

  it("lægger gemte felter oven på standarden og ignorerer ugyldige", () => {
    expect(toAgentSettings({ tasks: { reminders: false, ukendt: true }, schedule: "aldrig", signature: "  ", paused: { sales: true, ukendt: true, quotes: "ja" }, quoteApprovalThreshold: -5, syncInterval: "hvert sekund" })).toEqual({
      ...DEFAULT_AGENT_SETTINGS,
      tasks: { leads: true, replies: true, followups: true, reminders: false },
      paused: { sales: true },
    });
  });

  it("kørselsplanen afgør, hvilke planlagte kørsler en organisation er med i", () => {
    expect([scheduledFor("three_daily", true), scheduledFor("three_daily", false)]).toEqual([true, true]);
    expect([scheduledFor("morning", true), scheduledFor("morning", false)]).toEqual([true, false]);
    expect([scheduledFor("manual", true), scheduledFor("manual", false)]).toEqual([false, false]);
  });

  it("signaturen erstatter mailens afslutning", () => {
    const body = "Kære Mette,\n\nTak for snakken.\n\nMed venlig hilsen\nFirma A";
    expect(withSignature(body, "Mvh.\nKim, Firma A")).toBe("Kære Mette,\n\nTak for snakken.\n\nMvh.\nKim, Firma A");
    expect(withSignature("Kære Mette,\n\nTak.", "Kim")).toBe("Kære Mette,\n\nTak.\n\nKim");
    expect(withSignature(body, null)).toBe(body);
  });
});

import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import cookieParser from "cookie-parser";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";

// Agent-oversigten: GET /api/agents/overview og chat-toolet get_agent_overview. Databasen er in-memory; session og org-opslag
// er de rigtige.

const fake = vi.hoisted(() => ({ db: null as unknown as FakeDatabase }));
vi.mock("../db/supabase.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/supabase.js")>()),
  supabase: () => fake.db.client(),
  constructionDb: () => fake.db.client("construction"),
  syncDb: () => fake.db.client("sync"),
}));

const ORG_A = "00000000-0000-0000-0000-00000000000a";
const ORG_B = "00000000-0000-0000-0000-00000000000b";
const USER_A = "mester@firma-a.dk";
const USER_B = "mester@firma-b.dk";
const USER_NO_ORG = "uden@org.dk";

vi.stubEnv("SESSION_SECRET", "test-secret");

const { inboxAgentRouter } = await import("../api/inbox-agent.js");
const { createSessionToken } = await import("../auth/session.js");
const { inboxTools } = await import("../connectors/inbox/tools.js");
const { MAX_ITEMS } = await import("../connectors/inbox/agent-overview.js");

const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
const dateDaysAgo = (days: number) => daysAgo(days).slice(0, 10);

function seedLead(org: string, name: string, received = daysAgo(1)) {
  return fake.db.seed("inbox_items", [
    {
      org_id: org,
      outlook_message_id: `lead-${org}-${name}`,
      classification: "lead",
      from_name: name,
      from_email: "kunde@example.dk",
      subject: `Henvendelse fra ${name}`,
      parsed_data: { project_type: "badeværelse", confidence: 0.9 },
      received_at: received,
      processed: false,
    },
  ])[0]!;
}

interface QuoteSeed {
  status?: string;
  price?: number;
  sentDaysAgo?: number | null;
  projectStatus?: string;
  version?: number;
  projectId?: string | null;
}

function seedQuote(org: string, customer: string, { status = "udkast", price = 85_000, sentDaysAgo = null, projectStatus = "ny", version = 1, projectId = null }: QuoteSeed = {}) {
  let id = projectId;
  if (!id) {
    const [c] = fake.db.seed("construction.customers", [{ org_id: org, name: customer, email: "kunde@example.dk" }]);
    const [p] = fake.db.seed("construction.projects", [{ org_id: org, customer_id: c!.id, title: `Sag ${customer}`, type: "tagudskiftning", status: projectStatus }]);
    id = p!.id as string;
  }
  const [q] = fake.db.seed("construction.quotes", [
    {
      org_id: org,
      project_id: id,
      version,
      status,
      total_amount: price || null,
      sent_at: sentDaysAgo === null ? null : daysAgo(sentDaysAgo),
      followup_count: 0,
      last_followup_at: null,
      created_at: daysAgo(10),
    },
  ]);
  fake.db.seed("construction.quote_items", [{ quote_id: q!.id, description: "Arbejde", fixed_price: price }]);
  return { quoteId: q!.id as string, projectId: id };
}

function seedInvoice(org: string, number: string, { status = "Booked", amount = 1_000, dueDate = dateDaysAgo(10), currency = "DKK" } = {}) {
  fake.db.seed("sync.invoices", [
    { org_id: org, source: "dinero", external_id: number, invoice_number: number, status, amount, currency, invoice_date: dateDaysAgo(40), due_date: dueDate },
  ]);
}

const EMPTY = {
  inquiries: { count: 0, items: [] },
  quotes_draft: { count: 0, items: [] },
  followups_needed: { count: 0, items: [] },
  customer_responses: { count: 0, replies_enabled: true, items: [] },
  unbilled_work: { count: 0, total_amount: 0 },
  overdue_invoices: { count: 0, total_amount: 0 },
  projects_attention: { count: 0, items: [] },
};

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const app = express();
  app.use(cookieParser());
  app.use(inboxAgentRouter);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  fake.db = new FakeDatabase();
  fake.db.seed("organizations", [
    { id: ORG_A, name: "Firma A", theme: {} },
    { id: ORG_B, name: "Firma B", theme: {} },
  ]);
  const user = (email: string, orgId: string | null) => ({
    email,
    role: "user",
    active: true,
    org_id: orgId,
  });
  fake.db.seed("users", [user(USER_A, ORG_A), user(USER_B, ORG_B), user(USER_NO_ORG, null)]);
});

const getOverview = (user?: string) => fetch(`${baseUrl}/api/agents/overview`, { headers: user ? { cookie: `session=${createSessionToken(user)}` } : {} });

async function overviewFor(user: string) {
  const res = await getOverview(user);
  expect(res.status).toBe(200);
  return res.json();
}

describe("GET /api/agents/overview", () => {
  it("returnerer alle kategorier med counts og felter", async () => {
    seedLead(ORG_A, "Lars Jensen");
    fake.db.seed("inbox_items", [
      {
        org_id: ORG_A,
        outlook_message_id: "svar-1",
        classification: "quote_response",
        from_name: "Fjord Rådgivning",
        subject: "Sv: Tilbud",
        body_preview: "Hej,\n\nKan I starte   i uge 48?",
        parsed_data: { response_type: "question", confidence: 0.8, summary: "Spørgsmål" },
        received_at: daysAgo(1),
        processed: false,
      },
      // Behandlede elementer venter ikke.
      { org_id: ORG_A, outlook_message_id: "lead-gl", classification: "lead", from_name: "Gammel", received_at: daysAgo(9), processed: true },
    ]);
    const draft = seedQuote(ORG_A, "Hansen Byg");
    const sent = seedQuote(ORG_A, "Fjord Rådgivning", { status: "sendt", sentDaysAgo: 8 });
    seedQuote(ORG_A, "Lige sendt", { status: "sendt", sentDaysAgo: 1 });
    fake.db.seed("construction.projects", [{ org_id: ORG_A, title: "Afsluttet uden faktura", status: "afsluttet", completed_at: daysAgo(5) }]);
    seedInvoice(ORG_A, "F1", { amount: 5_000 });
    seedInvoice(ORG_A, "F2", { amount: 2_237.5 });
    seedInvoice(ORG_A, "betalt", { status: "Paid" });
    seedInvoice(ORG_A, "ikke-forfalden", { dueDate: "2999-01-01" });
    seedInvoice(ORG_A, "kladde", { status: "Draft" });
    seedInvoice(ORG_A, "euro", { currency: "EUR" });

    const body = await overviewFor(USER_A);

    expect(body.inquiries).toEqual({
      count: 1,
      items: [{ id: expect.any(String), from_name: "Lars Jensen", subject: "Henvendelse fra Lars Jensen", project_type: "badeværelse", received_at: expect.any(String) }],
    });
    expect(body.quotes_draft).toEqual({
      count: 1,
      items: [{ quote_id: draft.quoteId, customer_name: "Hansen Byg", project_type: "Tagudskiftning", total: 85_000, created_at: expect.any(String) }],
    });
    expect(body.followups_needed).toEqual({
      count: 1,
      items: [{ quote_id: sent.quoteId, customer_name: "Fjord Rådgivning", project_type: "Tagudskiftning", total: 85_000, days_since_sent: 8, followup_count: 0 }],
    });
    expect(body.customer_responses).toEqual({
      count: 1,
      replies_enabled: true,
      items: [{ id: expect.any(String), from_name: "Fjord Rådgivning", subject: "Sv: Tilbud", preview: "Hej, Kan I starte i uge 48?", response_type: "question", has_draft: false, received_at: expect.any(String) }],
    });
    expect(body.unbilled_work).toEqual({ count: 1, total_amount: 0 });
    expect(body.overdue_invoices).toEqual({ count: 2, total_amount: 7_237.5 });
  });

  it("viser 0 counts, når der ingen data er", async () => {
    expect(await overviewFor(USER_A)).toEqual(EMPTY);
  });

  it("begrænser items til max 5 pr. kategori, men tæller alle", async () => {
    for (let i = 0; i < MAX_ITEMS + 2; i++) {
      seedLead(ORG_A, `Kunde ${i}`, daysAgo(i + 1));
      seedQuote(ORG_A, `Udkast ${i}`);
      seedQuote(ORG_A, `Sendt ${i}`, { status: "sendt", sentDaysAgo: 4 + i });
      fake.db.seed("inbox_items", [{ org_id: ORG_A, outlook_message_id: `svar-${i}`, classification: "quote_response", from_name: `Svar ${i}`, received_at: daysAgo(i + 1), processed: false }]);
    }
    const body = await overviewFor(USER_A);
    for (const key of ["inquiries", "quotes_draft", "followups_needed", "customer_responses"]) {
      expect(body[key].count, key).toBe(MAX_ITEMS + 2);
      expect(body[key].items, key).toHaveLength(MAX_ITEMS);
    }
    expect(body.inquiries.items[0].from_name).toBe("Kunde 0");
    // Længst ventende opfølgning først.
    expect(body.followups_needed.items[0].days_since_sent).toBe(4 + MAX_ITEMS + 1);
  });

  it("medtager kun udkast, der kan sendes", async () => {
    seedQuote(ORG_A, "Uden pris", { price: 0 });
    seedQuote(ORG_A, "Annulleret sag", { projectStatus: "annulleret" });
    seedQuote(ORG_A, "Afsluttet sag", { projectStatus: "afsluttet" });
    const old = seedQuote(ORG_A, "Ny version sendt");
    seedQuote(ORG_A, "Ny version sendt", { status: "sendt", sentDaysAgo: 1, version: 2, projectId: old.projectId });
    const body = await overviewFor(USER_A);
    expect(body.quotes_draft).toEqual({ count: 0, items: [] });
  });

  it("holder organisationerne adskilt", async () => {
    seedLead(ORG_B, "Kunde hos B");
    seedQuote(ORG_B, "Udkast hos B");
    seedQuote(ORG_B, "Sendt hos B", { status: "sendt", sentDaysAgo: 8 });
    fake.db.seed("inbox_items", [{ org_id: ORG_B, outlook_message_id: "svar-b", classification: "quote_response", from_name: "B", received_at: daysAgo(1), processed: false }]);
    seedInvoice(ORG_B, "F-B");
    fake.db.seed("construction.projects", [{ org_id: ORG_B, title: "Ufaktureret hos B", status: "i_gang" }]);

    expect(await overviewFor(USER_A)).toEqual(EMPTY);
    const b = await overviewFor(USER_B);
    expect(b.inquiries.count).toBe(1);
    expect(b.quotes_draft.count).toBe(1);
    expect(b.followups_needed.count).toBe(1);
    expect(b.customer_responses.count).toBe(1);
    expect(b.overdue_invoices.count).toBe(1);
    expect(b.unbilled_work.count).toBe(1);
    // Sagen er i gang uden dokumenter.
    expect(b.projects_attention.count).toBe(1);
  });

  it("flagger aktive projekter med overskredet budget, passeret deadline eller uden dokumenter", async () => {
    const [late, over, fine, lead] = fake.db.seed("construction.projects", [
      { org_id: ORG_A, title: "Forsinket", status: "i_gang", deadline: dateDaysAgo(3) },
      { org_id: ORG_A, title: "Overskredet", status: "i_gang" },
      { org_id: ORG_A, title: "I orden", status: "i_gang" },
      // Ikke vundet endnu: ikke et projekt.
      { org_id: ORG_A, title: "Tilbud sendt", status: "tilbud_sendt", deadline: dateDaysAgo(3) },
    ]);
    const [quote] = fake.db.seed("construction.quotes", [{ org_id: ORG_A, project_id: over!.id, version: 1, status: "accepteret" }]);
    fake.db.seed("construction.quote_items", [{ quote_id: quote!.id, description: "Arbejde", estimated_hours: 10, hourly_rate: 500, actual_hours: 12 }]);
    fake.db.seed("construction.documents", [
      { org_id: ORG_A, project_id: late!.id, file_name: "a.pdf", file_type: "application/pdf", file_size: 1, storage_path: "a" },
      { org_id: ORG_A, project_id: over!.id, file_name: "b.pdf", file_type: "application/pdf", file_size: 1, storage_path: "b" },
    ]);
    void lead;

    const body = await overviewFor(USER_A);
    expect(body.projects_attention).toEqual({
      count: 3,
      items: [
        { id: late!.id, title: "Forsinket", customer_name: null, phase: "udforelse", severity: "danger", issues: [{ kind: "deadline", date: dateDaysAgo(3), days: 3 }] },
        { id: over!.id, title: "Overskredet", customer_name: null, phase: "udforelse", severity: "danger", issues: [{ kind: "budget", amount: 1_000 }] },
        { id: fine!.id, title: "I orden", customer_name: null, phase: "udforelse", severity: "warning", issues: [{ kind: "documents" }] },
      ],
    });
  });

  it("kræver login og en organisation", async () => {
    expect((await getOverview()).status).toBe(401);
    expect((await getOverview(USER_NO_ORG)).status).toBe(403);
  });
});

describe("get_agent_overview", () => {
  it("returnerer samme data som endpointet", async () => {
    seedLead(ORG_A, "Lars Jensen");
    seedQuote(ORG_A, "Hansen Byg");
    seedQuote(ORG_A, "Fjord Rådgivning", { status: "sendt", sentDaysAgo: 8 });
    seedInvoice(ORG_A, "F1");
    const tool = inboxTools.find((t) => t.name === "get_agent_overview")!;
    expect(tool.annotations?.readOnlyHint).toBe(true);
    const output = await tool.run({ userId: USER_A, accessToken: async () => "token" } as never, {});
    expect(JSON.parse(output)).toEqual(await overviewFor(USER_A));
  });
});

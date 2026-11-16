import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import cookieParser from "cookie-parser";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";

// Agenter-siden (/api/agents …): agenterne fra config/agents.ts med status ud fra forbindelserne, ventende godkendelser,
// seneste aktivitet og aktivitetslog fra agent_actions og sync-kørsler, indstillinger pr. agent (pause, grænse, interval), og
// hvad en pause gør i pipelinen og synken. Kun egen organisation. Databasen er in-memory; session og org-opslag er de rigtige.

const fake = vi.hoisted(() => ({ db: null as unknown as FakeDatabase, connected: {} as Record<string, string[]> }));
vi.mock("../db/supabase.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/supabase.js")>()),
  supabase: () => fake.db.client(),
  constructionDb: () => fake.db.client("construction"),
  syncDb: () => fake.db.client("sync"),
  listOutlookMailboxes: async () => [],
}));
// Forbindelser pr. bruger: fake.connected[email] = ["outlook", "dinero"].
vi.mock("../db/users.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/users.js")>()),
  getConnectorStatus: async (emails: string[]) =>
    new Map(
      emails.map((e) => {
        const on = (c: string) => (fake.connected[e] ?? []).includes(c);
        return [e, { outlook: on("outlook"), dinero: { connected: on("dinero") }, economic: { connected: on("economic") }, ordrestyring: { connected: on("ordrestyring") } }];
      }),
    ),
}));

vi.stubEnv("SESSION_SECRET", "test-secret");

const { agentsPageRouter, syncSummary } = await import("../api/agents-page.js");
const { createSessionToken } = await import("../auth/session.js");
const { AGENT_DEFINITIONS, UPCOMING_AGENTS } = await import("../config/agents.js");
const { actionActivity } = await import("../connectors/agents/agents-page.js");
const { manualScanSummary } = await import("../connectors/inbox/agents.js");
const { approvalThreshold } = await import("../connectors/quotes/quote-page.js");
const { DEFAULT_AGENT_SETTINGS, effectiveTasks, getAgentSettings } = await import("../db/agent-settings.js");
const { syncDue } = await import("../jobs/sync-all.js");

const ORG_A = "00000000-0000-0000-0000-00000000000a";
const ORG_B = "00000000-0000-0000-0000-00000000000b";
const USER_A = "kontor@firma-a.dk";
const ADMIN_A = "mester@firma-a.dk";
const USER_B = "kontor@firma-b.dk";

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(agentsPageRouter);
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
    draft_content: { to: "kunde@example.dk", subject: `Emne ${type}`, body: "Tekst" },
    created_at: ago(10),
    ...extra,
  };
}

beforeEach(() => {
  fake.db = new FakeDatabase();
  fake.connected = {};
  fake.db.seed("organizations", [
    { id: ORG_A, name: "Firma A", theme: {}, active: true, enabled_personal_connectors: ["outlook", "dinero", "ordrestyring"] },
    { id: ORG_B, name: "Firma B", theme: {}, active: true, enabled_personal_connectors: ["outlook", "dinero"] },
  ]);
  fake.db.seed("users", [
    { email: USER_A, role: "user", active: true, org_id: ORG_A },
    { email: ADMIN_A, role: "org_admin", active: true, org_id: ORG_A },
    { email: USER_B, role: "user", active: true, org_id: ORG_B },
  ]);
});

describe("GET /api/agents", () => {
  it("viser alle agenter fra konfigurationen med status ud fra organisationens forbindelser", async () => {
    fake.connected = { [USER_A]: ["outlook"], [USER_B]: ["dinero"] };
    const res = await api("/api/agents", USER_A);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.agents.map((a: { slug: string }) => a.slug)).toEqual(AGENT_DEFINITIONS.map((a) => a.slug));
    expect(data.upcoming).toHaveLength(UPCOMING_AGENTS.length);
    const by = Object.fromEntries(data.agents.map((a: { slug: string }) => [a.slug, a]));
    expect(by.sales).toMatchObject({ status: "active", runnable: true, runEndpoint: "/api/agents/sales/run", connectedSystems: ["Outlook"] });
    expect(by.quotes.status).toBe("active");
    // Dinero er kun forbundet i en anden organisation.
    expect(by.invoicing).toMatchObject({ status: "not_configured", reason: "Forbind Dinero eller e-conomic." });
    expect(by.sync).toMatchObject({ status: "not_configured", setupHref: "#integrations" });
    expect(by.finance.configurable).toBe(false);
    expect(by.sales.activeOn[0]).toEqual({ label: "Godkendelser → Mail", href: "/chat#approvals/mail" });
    expect(data.canEdit).toBe(false);
    expect((await api("/api/agents", null)).status).toBe(401);
  });

  it("tæller ventende godkendelser og viser seneste aktivitet pr. agent, kun for egen organisation", async () => {
    fake.db.seed("agent_actions", [
      action(ORG_A, "reply_draft", { created_at: ago(30) }),
      action(ORG_A, "reply_to_question", { created_at: ago(5), draft_content: { to: "kunde@example.dk", subject: "Re", body: "x", responseType: "question" } }),
      action(ORG_A, "quote_send", { status: "approved", created_at: ago(60), draft_content: { to: "kunde@example.dk", subject: "Tilbud", body: "x", totalExclVat: 45_000 } }),
      action(ORG_A, "followup"),
      action(ORG_A, "payment_reminder"),
      action(ORG_B, "reply_draft", { created_at: ago(1) }),
    ]);
    const data = await (await api("/api/agents", USER_A)).json();
    const by = Object.fromEntries(data.agents.map((a: { slug: string }) => [a.slug, a]));
    expect([by.sales.pendingCount, by.quotes.pendingCount, by.invoicing.pendingCount, by.project.pendingCount]).toEqual([2, 1, 1, 0]);
    expect(by.sales.approvalsHref).toBe("/chat#approvals/mail");
    expect(by.sales.lastActivity.text).toBe("Skrev svar på spørgsmål fra kunde@example.dk");
    expect(by.project.lastActivity).toBeNull();
  });
});

describe("GET /api/agents/:slug", () => {
  it("giver opgaver, aktivitetslog med input, output og hvorfor, indstillinger og systemer", async () => {
    fake.connected = { [ADMIN_A]: ["outlook"] };
    const [lead] = fake.db.seed("inbox_items", [{ org_id: ORG_A, outlook_message_id: "m1", classification: "lead", from_name: "Kirsten Lund", from_email: "kirsten@example.dk", subject: "Nyt badeværelse i Ordrup" }]);
    fake.db.seed("agent_actions", [
      action(ORG_A, "quote_send", {
        inbox_item_id: lead!.id,
        related_ids: { lead_id: lead!.id },
        draft_content: { to: "kirsten@example.dk", subject: "Tilbud", body: "x", totalExclVat: 120_000, priceSource: "calculated" },
      }),
      action(ORG_A, "reply_draft", { created_at: ago(1) }),
      action(ORG_B, "quote_send", { created_at: ago(2) }),
    ]);
    const res = await api("/api/agents/quotes", ADMIN_A);
    expect(res.status).toBe(200);
    const agent = await res.json();
    expect(agent.tasks.day1).toContain("Skrive tilbudsbrev klar til afsendelse");
    expect(agent.activity).toEqual([
      {
        id: expect.any(String),
        at: expect.any(String),
        title: "Udarbejdede tilbud til Kirsten Lund",
        short: "Udarbejdede tilbud til Kirsten Lund",
        input: 'Mail fra Kirsten Lund: "Nyt badeværelse i Ordrup"',
        output: "Tilbud på 120.000 kr. ekskl. moms, venter på din godkendelse",
        why: "Prisen er beregnet ud fra jeres prisregler og tidligere sager",
        state: "pending",
        href: `/quotes/${lead!.id}`,
      },
    ]);
    expect(agent.settings).toMatchObject({ active: true, canPause: true, autonomy: "approval", approvalThreshold: { value: null, default: 250_000 }, syncInterval: null, sales: null });
    expect(agent.systems).toEqual([{ satisfied: true, systems: [{ key: "outlook", name: "Outlook", connected: true }] }]);
    expect(agent.canEdit).toBe(true);
  });

  it("henter aktivitetsloggen side for side med before", async () => {
    fake.db.seed("agent_actions", Array.from({ length: 55 }, (_, i) => action(ORG_A, "payment_reminder", { created_at: ago(i + 1) })));
    const first = await (await api("/api/agents/invoicing", USER_A)).json();
    expect(first.activity).toHaveLength(50);
    expect(first.activityHasMore).toBe(true);
    const next = await (await api(`/api/agents/invoicing/activity?before=${encodeURIComponent(first.activity.at(-1).at)}`, USER_A)).json();
    expect(next.entries).toHaveLength(5);
    expect(next.hasMore).toBe(false);
    expect(new Set([...first.activity, ...next.entries].map((e: { id: string }) => e.id)).size).toBe(55);
  });

  it("viser datasynkroniseringens kørsler som aktivitet", async () => {
    fake.db.seed("sync.sync_jobs", [
      { org_id: ORG_A, connector: "dinero", entity: "invoices", status: "completed", records_synced: 340, started_at: ago(20), completed_at: ago(19), created_at: ago(20) },
      { org_id: ORG_A, connector: "economic", entity: "contacts", status: "failed", records_synced: 0, error: "401 Unauthorized", created_at: ago(30) },
      { org_id: ORG_B, connector: "dinero", entity: "invoices", status: "completed", records_synced: 1, created_at: ago(1) },
    ]);
    const agent = await (await api("/api/agents/sync", USER_A)).json();
    expect(agent.activity.map((e: { title: string; output: string; state: string }) => [e.title, e.output, e.state])).toEqual([
      ["Synkroniserede fakturaer fra Dinero", "340 fakturaer opdateret i ABSALO", "done"],
      ["Synkroniserede kontakter fra e-conomic", "Synkroniseringen fejlede", "failed"],
    ]);
    expect(agent.lastSync).toEqual({ at: expect.any(String), status: "completed", running: false });
  });

  it("giver 404 for en ukendt agent", async () => {
    expect((await api("/api/agents/ukendt", USER_A)).status).toBe(404);
  });
});

describe("PUT /api/agents/:slug/settings", () => {
  it("pauser og genoptager en agent, gemmer grænse og interval, og afviser felter agenten ikke har", async () => {
    fake.connected = { [ADMIN_A]: ["outlook"] };
    expect((await api("/api/agents/quotes/settings", USER_A, { method: "PUT", body: { active: false } })).status).toBe(403);

    const paused = await api("/api/agents/quotes/settings", ADMIN_A, { method: "PUT", body: { active: false, approvalThreshold: 400_000 } });
    expect(paused.status).toBe(200);
    expect(await paused.json()).toMatchObject({ status: "paused", settings: { active: false, approvalThreshold: { value: 400_000 } } });
    expect(await getAgentSettings(ORG_A)).toMatchObject({ paused: { quotes: true }, quoteApprovalThreshold: 400_000 });
    expect(await getAgentSettings(ORG_B)).toEqual(DEFAULT_AGENT_SETTINGS);

    await api("/api/agents/sync/settings", ADMIN_A, { method: "PUT", body: { syncInterval: "hourly" } });
    await api("/api/agents/quotes/settings", ADMIN_A, { method: "PUT", body: { active: true } });
    expect(await getAgentSettings(ORG_A)).toMatchObject({ paused: {}, quoteApprovalThreshold: 400_000, syncInterval: "hourly" });

    expect((await api("/api/agents/sales/settings", ADMIN_A, { method: "PUT", body: { syncInterval: "hourly" } })).status).toBe(400);
    expect((await api("/api/agents/finance/settings", ADMIN_A, { method: "PUT", body: { active: false } })).status).toBe(400);
    expect((await api("/api/agents/quotes/settings", ADMIN_A, { method: "PUT", body: { approvalThreshold: -1 } })).status).toBe(400);
    expect((await api("/api/agents/quotes/settings", ADMIN_A, { method: "PUT", body: { autonomy: "auto" } })).status).toBe(400);
  });

  it("tilbudsagentens grænse bruges på tilbudssiden, ellers platformens standard", () => {
    expect(approvalThreshold(400_000)).toBe(400_000);
    expect(approvalThreshold(null)).toBe(250_000);
  });
});

describe("POST /api/agents/:slug/run", () => {
  it("kører ikke en pauset agent eller en agent, der ikke kan køres manuelt", async () => {
    await api("/api/agents/sales/settings", ADMIN_A, { method: "PUT", body: { active: false } });
    const sales = await api("/api/agents/sales/run", USER_A, { method: "POST" });
    expect(sales.status).toBe(409);
    expect((await sales.json()).error).toContain("pauset");
    expect((await api("/api/agents/finance/run", USER_A, { method: "POST" })).status).toBe(409);
  });

  it("siger det, når der ikke er noget at synkronisere eller ingen indbakke at scanne", async () => {
    expect((await api("/api/agents/sync/run", USER_A, { method: "POST" })).status).toBe(400);
    expect((await api("/api/agents/sales/run", USER_A, { method: "POST" })).status).toBe(400);
  });
});

describe("hvad indstillingerne gør", () => {
  it("en pauset agent stopper sine trin i salgs-pipelinen", () => {
    const tasks = DEFAULT_AGENT_SETTINGS.tasks;
    expect(effectiveTasks({ tasks, paused: {} })).toEqual(tasks);
    expect(effectiveTasks({ tasks, paused: { sales: true } })).toEqual({ leads: false, replies: false, followups: true, reminders: true });
    expect(effectiveTasks({ tasks, paused: { quotes: true, invoicing: true } })).toEqual({ leads: true, replies: true, followups: false, reminders: false });
  });

  it("synkroniseringens interval og pause afgør, hvornår en organisation synkroniseres", () => {
    const now = new Date("2026-11-11T10:00:00Z");
    const minutesAgo = (m: number) => new Date(now.getTime() - m * 60_000).toISOString();
    const settings = (syncInterval: (typeof DEFAULT_AGENT_SETTINGS)["syncInterval"], paused = {}) => ({ syncInterval, paused });
    expect(syncDue(settings("three_daily"), "scheduler", null, now)).toBe(true);
    expect(syncDue(settings("three_daily"), "interval", null, now)).toBe(false);
    expect(syncDue(settings("hourly"), "scheduler", null, now)).toBe(false);
    expect(syncDue(settings("hourly"), "interval", minutesAgo(30), now)).toBe(false);
    expect(syncDue(settings("hourly"), "interval", minutesAgo(59), now)).toBe(true);
    expect(syncDue(settings("quarter_hour"), "interval", null, now)).toBe(true);
    expect(syncDue(settings("daily"), "interval", minutesAgo(600), now)).toBe(false);
    expect(syncDue(settings("manual"), "api", null, now)).toBe(false);
    expect(syncDue(settings("hourly", { sync: true }), "interval", null, now)).toBe(false);
    expect(syncDue(settings("hourly"), "api", minutesAgo(1), now)).toBe(true);
  });
});

describe("tekster", () => {
  it("beskriver en agent-handling med input, output og hvorfor", () => {
    const base = { id: "a1", orgId: ORG_A, mailboxUser: null, inboxItemId: "i1", relatedIds: {}, error: null, rejectedReason: null, createdAt: ago(1), approvedAt: null, approvedBy: null, rejectedAt: null, rejectedBy: null };
    const reply = actionActivity(
      { ...base, actionType: "reply_draft", status: "rejected", rejectedReason: "Forkert kunde", draft: { to: "a@b.dk", subject: "Re", body: "x", missing: ["adresse", "areal"] } },
      { fromName: "Kirsten Lund", fromEmail: "a@b.dk", subject: null },
    );
    expect(reply).toMatchObject({ title: "Skrev opklarende svar til Kirsten Lund", input: "Mail fra Kirsten Lund", output: "Svar med spørgsmål til kunden, afvist: Forkert kunde", why: "Henvendelsen manglede: adresse, areal", state: "rejected" });
    const reminder = actionActivity(
      { ...base, actionType: "payment_reminder", status: "pending_approval", draft: { to: "a@b.dk", subject: "Rykker", body: "x", invoice: { number: "1043", amount: 12_500, currency: "DKK", dueDate: "2026-10-01", daysOverdue: 9 } } },
      undefined,
    );
    expect(reminder).toMatchObject({ title: "Skrev rykker for faktura 1043 til a@b.dk", input: "Faktura 1043 på 12.500 kr., forfalden 2026-10-01", why: "Fakturaen er 9 dage over forfald", href: "/chat#approvals/billing" });
  });

  it("opsummerer en manuel synkronisering", () => {
    const connector = (synced: Record<string, number>, failed: { entity: string; error: string }[] = []) => ({ connector: "dinero" as const, account: "Firma A", synced, failed, warnings: [] });
    expect(syncSummary({ orgId: ORG_A, orgName: "Firma A", dinero: connector({ contacts: 12, invoices: 1 }), economic: null, autoLinked: null, warnings: [] } as never)).toBe(
      "Hentede 12 kontakter og 1 faktura fra Dinero",
    );
    expect(syncSummary({ orgId: ORG_A, orgName: "Firma A", dinero: connector({}, [{ entity: "invoices", error: "x" }]), economic: null, autoLinked: null, warnings: [] } as never)).toBe(
      "Fakturaer fra Dinero fejlede",
    );
  });

  it("beskriver resultatet af en manuel kørsel af salgsagenten", () => {
    expect(manualScanSummary({ scanned: 0, leads: 0, failed: 0 })).toBe("Ingen nye mails og intet at følge op på");
    expect(manualScanSummary({ scanned: 3, leads: 1, failed: 0, quotes_drafted: 1, followups_drafted: 2 })).toBe("Scannede 3 mails, fandt 1 lead, forberedte 1 tilbud, skrev 2 opfølgninger");
    expect(manualScanSummary({ scanned: 0, leads: 0, failed: 0, quotes_lost: 1 })).toBe("1 tilbud markeret som tabt");
    expect(manualScanSummary({ scanned: 10, leads: 1, failed: 0 })).toBe("Scannede 10 mails, fandt 1 lead");
    expect(manualScanSummary({ scanned: 3, leads: 0, failed: 1 })).toBe("Scannede 3 mails, fandt 0 leads, 1 mail fejlede");
  });
});

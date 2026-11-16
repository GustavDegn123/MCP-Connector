import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import cookieParser from "cookie-parser";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";

// Overblik: økonomi (omsætning, DB/DG, fordringer, alder, måneder, DG pr. opgavetype), tilbudspipelinen og indsigterne.
// Beregningerne testes som rene funktioner; endpoints mod en in-memory database med rigtig session og org-opslag.

const fake = vi.hoisted(() => ({ db: null as unknown as FakeDatabase }));
vi.mock("../db/supabase.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/supabase.js")>()),
  supabase: () => fake.db.client(),
  constructionDb: () => fake.db.client("construction"),
  syncDb: () => fake.db.client("sync"),
}));
vi.stubEnv("SESSION_SECRET", "test-secret");

const { overviewRouter } = await import("../api/overview.js");
const { createSessionToken } = await import("../auth/session.js");
const { agingBuckets, economyFrom, jobCategory, marginByJobType, monthlyRevenue, periodRange, receivableInvoices, revenue } = await import("../connectors/overview/economy.js");
const { pipelineCards, quoteKpis } = await import("../connectors/overview/quotes.js");
const { resolveQuoteStage } = await import("../connectors/overview/stages.js");
const { insightsFrom } = await import("../connectors/overview/insights.js");
const { clearErpCache, liveInvoiceState } = await import("../connectors/overview/sources.js");
const { availableFilters, caseMatches, filterErpData, matchingProjectIds } = await import("../connectors/overview/filters.js");
type ErpData = import("../connectors/overview/sources.js").ErpData;
type ErpInvoice = import("../connectors/overview/sources.js").ErpInvoice;
type QuotesInput = import("../connectors/overview/quotes.js").QuotesInput;

const ORG_A = "00000000-0000-0000-0000-00000000000a";
const ORG_B = "00000000-0000-0000-0000-00000000000b";
const USER_A = "kontor@firma-a.dk";
const USER_B = "kontor@firma-b.dk";
const NOW = "2026-11-11";

const invoice = (over: Partial<ErpInvoice> = {}): ErpInvoice => ({
  source: "economic",
  number: "1",
  customer: "Kunde",
  date: "2026-10-01",
  dueDate: "2026-10-15",
  state: "paid",
  gross: 1250,
  net: 1000,
  caseId: null,
  ...over,
});
const erp = (over: Partial<ErpData> = {}): ErpData => ({ sources: [{ key: "economic", name: "e-conomic", ok: true }], invoices: [], costs: [], hasCostSource: false, cases: [], ...over });

describe("perioder", () => {
  it("12 måneder slutter i dag og sammenlignes med de 12 måneder før", () => {
    expect(periodRange("12m", NOW)).toMatchObject({ from: "2025-11-12", to: NOW, previousFrom: "2024-11-12", previousTo: "2025-11-11" });
    expect(periodRange("week", NOW)).toMatchObject({ from: "2026-11-05", to: NOW, previousFrom: "2026-10-29", previousTo: "2026-11-04" });
  });
});

describe("økonomi", () => {
  it("tæller regnskabets fakturaer og ikke sagssystemets, når begge er tilkoblet (ingen dobbelttælling)", () => {
    const all = [invoice(), invoice({ source: "ordrestyring", number: "OS-1" }), invoice({ state: "draft" })];
    expect(receivableInvoices(all).map((i) => i.source)).toEqual(["economic"]);
    expect(receivableInvoices([invoice({ source: "minuba" })]).map((i) => i.source)).toEqual(["minuba"]);
  });

  it("omsætningen er ekskl. moms, når alle fakturaer oplyser det, ellers inkl. moms", () => {
    expect(revenue([invoice(), invoice({ net: 2000, gross: 2500 })], "2026-01-01", NOW)).toEqual({ total: 3000, count: 2, basis: "net" });
    expect(revenue([invoice(), invoice({ net: null, gross: 2500 })], "2026-01-01", NOW)).toEqual({ total: 3750, count: 2, basis: "gross" });
  });

  it("grupperer åbne fordringer efter dage over forfald", () => {
    const buckets = agingBuckets(
      [
        invoice({ state: "sent", dueDate: "2026-11-20", gross: 100 }),
        invoice({ state: "overdue", dueDate: "2026-11-01", gross: 200 }),
        invoice({ state: "overdue", dueDate: "2026-09-20", gross: 300 }),
        invoice({ state: "overdue", dueDate: "2026-06-01", gross: 400 }),
        invoice({ state: "paid", dueDate: "2026-06-01", gross: 999 }),
      ],
      NOW,
    );
    expect(buckets.map((b) => [b.key, b.count, b.amount])).toEqual([
      ["not_due", 1, 100],
      ["d1_30", 1, 200],
      ["d31_60", 1, 300],
      ["d60_plus", 1, 400],
    ]);
  });

  it("viser kun omsætning pr. måned med mindst tre måneder med fakturaer", () => {
    const range = periodRange("6m", NOW);
    expect(monthlyRevenue([invoice({ date: "2026-10-01" }), invoice({ date: "2026-09-01" })], range)).toBeNull();
    const series = monthlyRevenue([invoice({ date: "2026-10-01" }), invoice({ date: "2026-09-01" }), invoice({ date: "2026-07-03", net: 500 })], range)!;
    expect(series.months[0]!.month).toBe("2026-05");
    expect(series.months.find((m) => m.month === "2026-07")!.revenue).toBe(500);
    expect(series.months).toHaveLength(7);
  });

  it("DB og DG kræver omkostninger; uden dem er de tomme med en forklaring", () => {
    const range = periodRange("12m", NOW);
    const none = economyFrom(erp({ invoices: [invoice()] }), range, null, NOW);
    expect(none.kpis.revenue.value).toBe(1000);
    expect(none.kpis.contribution).toMatchObject({ value: null, note: expect.stringContaining("Minuba") });
    expect(none.kpis.margin.value).toBeNull();

    const withCosts = economyFrom(
      erp({ invoices: [invoice({ source: "minuba", net: 10_000, gross: 12_500 })], costs: [{ source: "minuba", supplier: "Stark", date: "2026-10-02", net: 6_000, caseId: null }], hasCostSource: true }),
      range,
      null,
      NOW,
    );
    expect(withCosts.kpis.contribution.value).toBe(4_000);
    expect(withCosts.kpis.margin.value).toBe(40);
    expect(withCosts.kpis.margin.sources).toEqual(["Minuba"]);
  });

  it("uden tilkoblede systemer er alle tal tomme", () => {
    const empty = economyFrom(erp({ sources: [] }), periodRange("12m", NOW), null, NOW);
    expect(empty).toMatchObject({ connected: false, monthly: null, aging: null, marginByType: [] });
    expect(empty.kpis.revenue.value).toBeNull();
    expect(empty.kpis.overdue.value).toBeNull();
  });

  it("DG pr. opgavetype ud fra sagens titel, med omsætning og leverandørfakturaer på sagen", () => {
    expect(jobCategory("Nyt tag på parcelhus")).toBe("Tag");
    expect(jobCategory("Renovering af badeværelse")).toBe("Bad");
    expect(jobCategory("Diverse service")).toBe("Andet");
    const rows = marginByJobType(
      erp({
        hasCostSource: true,
        cases: [{ source: "minuba", id: "7", number: "O-7", title: "Tagudskiftning", status: "Aktiv", budget: null, customer: null, department: null, leaders: [] }],
        invoices: [invoice({ source: "minuba", caseId: "7", net: 20_000 })],
        costs: [{ source: "minuba", supplier: "Stark", date: "2026-10-05", net: 15_000, caseId: "7" }],
      }),
      periodRange("12m", NOW),
    );
    expect(rows).toEqual([{ type: "Tag", revenue: 20_000, cost: 15_000, cases: 1, marginPct: 25 }]);
  });

  it("sagssystemets fakturastatus: kladde, betalt og forfalden ud fra forfaldsdatoen", () => {
    expect(liveInvoiceState("Udkast", null, NOW)).toBe("draft");
    expect(liveInvoiceState("Betalt", "2026-01-01", NOW)).toBe("paid");
    expect(liveInvoiceState("Eksporteret", "2026-11-01", NOW)).toBe("overdue");
    expect(liveInvoiceState("Sendt", "2026-12-01", NOW)).toBe("sent");
  });
});

describe("resolveQuoteStage", () => {
  const base = {
    quoteStatus: null,
    projectStatus: null,
    hasErpProject: false,
    pendingQuoteSend: false,
    sentReplies: 0,
    latestResponse: null,
    declined: false,
    sentAt: null,
    lastActivityAt: null,
  } satisfies Parameters<typeof resolveQuoteStage>[0];
  const stage = (over: Partial<typeof base> | Record<string, unknown>) => resolveQuoteStage({ ...base, ...over } as never, { now: NOW, lostAfter: 30 });
  const sent = { quoteStatus: "sendt", projectStatus: "tilbud_sendt", sentAt: "2026-11-02T19:00:00Z", lastActivityAt: "2026-11-02T19:00:00Z" };

  it("Ny henvendelse: intet sendt til kunden, højst et svar-udkast til godkendelse", () => {
    expect(stage({})).toBe("lead");
  });

  it("I gang: vi har svaret kunden, men der er intet tilbudsudkast", () => {
    expect(stage({ sentReplies: 1 })).toBe("in_progress");
    // Et tilbudsudkast, der ikke venter på godkendelse (fx uden pris endnu), arbejdes der stadig på.
    expect(stage({ quoteStatus: "udkast", projectStatus: "ny" })).toBe("in_progress");
  });

  it("Til godkendelse: tilbudsudkastet venter på godkendelse", () => {
    expect(stage({ quoteStatus: "udkast", projectStatus: "ny", pendingQuoteSend: true })).toBe("approval");
  });

  it("Sendt: godkendt og sendt, vi venter på kunden", () => {
    expect(stage(sent)).toBe("sent");
    expect(stage({ ...sent, latestResponse: "question" })).toBe("sent");
  });

  it("Forhandling: kundens seneste svar er et ønske om ændringer", () => {
    expect(stage({ ...sent, latestResponse: "negotiation" })).toBe("negotiation");
  });

  it("Vundet: accepteret tilbud, sag i sagssystemet eller sag sat i gang", () => {
    expect(stage({ ...sent, quoteStatus: "accepteret", projectStatus: "accepteret" })).toBe("won");
    expect(stage({ ...sent, projectStatus: "i_gang" })).toBe("won");
    expect(stage({ ...sent, projectStatus: "afsluttet" })).toBe("won");
  });

  it("kanten: tilbud sendt + projekt oprettet i sagssystemet = Vundet, ikke Sendt", () => {
    expect(stage({ ...sent, hasErpProject: true })).toBe("won");
    // Også selvom kundens seneste svar var en forhandling, og tilbuddet er gammelt.
    expect(stage({ ...sent, hasErpProject: true, latestResponse: "negotiation", sentAt: "2026-01-01T00:00:00Z", lastActivityAt: "2026-01-01T00:00:00Z" })).toBe("won");
  });

  it("Tabt: afslag, lukket henvendelse eller ingen respons i 30 dage", () => {
    expect(stage({ ...sent, quoteStatus: "afvist" })).toBe("lost");
    expect(stage({ ...sent, latestResponse: "rejected" })).toBe("lost");
    expect(stage({ sentReplies: 1, declined: true })).toBe("lost");
    expect(stage({ ...sent, sentAt: "2026-10-12T08:00:00Z", lastActivityAt: "2026-10-12T08:00:00Z" })).toBe("lost");
    expect(stage({ ...sent, sentAt: "2026-10-13T08:00:00Z", lastActivityAt: "2026-10-13T08:00:00Z" })).toBe("sent");
    // Grænsen kan sættes.
    expect(resolveQuoteStage({ ...base, ...sent } as never, { now: NOW, lostAfter: 7 })).toBe("lost");
  });
});

describe("tilbudspipeline", () => {
  const project = (id: string, over: Record<string, unknown> = {}) =>
    ({ id, orgId: ORG_A, customerId: "c1", title: `Sag ${id}`, address: null, type: null, squareMeters: null, status: "ny", deadline: null, notes: null, source: "manual", createdAt: "2026-10-01T08:00:00Z", completedAt: null, ...over }) as never;
  const quote = (id: string, projectId: string, status: string, over: Record<string, unknown> = {}) =>
    ({
      quote: { id, orgId: ORG_A, projectId, version: 1, totalAmount: 50_000, status, sentAt: null, acceptedAt: null, notes: null, createdAt: "2026-10-01T08:00:00Z", ...over },
      items: [],
      totals: { estimatedHours: 0, estimatedLabor: 0, estimatedMaterials: 0, estimatedTotal: 50_000 },
    }) as never;
  const action = (id: string, type: string, status: string, related: Record<string, string>, over: Record<string, unknown> = {}) =>
    ({ id, actionType: type, status, inboxItemId: related.lead_id ?? null, relatedIds: related, draft: { to: "", subject: "", body: "" }, createdAt: "2026-11-01T08:00:00Z", approvedAt: status === "approved" ? "2026-11-01T09:00:00Z" : null, ...over }) as never;
  const inbox = (id: string, over: Record<string, unknown> = {}) =>
    ({ id, classification: "lead", subject: `Mail ${id}`, fromName: "Kunde", fromEmail: "k@example.dk", receivedAt: "2026-11-01T07:00:00Z", createdAt: "2026-11-01T07:00:00Z", processed: false, projectId: null, quoteId: null, parsedData: null, ...over }) as never;

  function input(over: Partial<QuotesInput> = {}): QuotesInput {
    return {
      projects: [
        project("p-approval", { deadline: "2026-11-14", source: "inbox" }),
        project("p-sent", { status: "tilbud_sendt" }),
        project("p-neg", { status: "tilbud_sendt" }),
        project("p-erp", { title: "Malerarbejde, Valby", status: "tilbud_sendt", source: "inbox" }),
        project("p-won", { status: "accepteret" }),
        project("p-old", { status: "tilbud_sendt" }),
      ],
      quotes: [
        quote("q-approval", "p-approval", "udkast"),
        quote("q-sent", "p-sent", "sendt", { sentAt: "2026-11-03T08:00:00Z" }),
        quote("q-neg", "p-neg", "sendt", { sentAt: "2026-11-05T08:00:00Z" }),
        quote("q-erp", "p-erp", "sendt", { sentAt: "2026-11-02T19:18:50Z" }),
        quote("q-won", "p-won", "accepteret", { sentAt: "2026-10-02T08:00:00Z", acceptedAt: "2026-10-10T08:00:00Z" }),
        quote("q-old", "p-old", "sendt", { sentAt: "2026-09-01T08:00:00Z" }),
      ],
      customers: new Map([["c1", "Mette Jensen"]]),
      actions: [
        action("a1", "quote_send", "pending_approval", { lead_id: "l-approval", quote_id: "q-approval", project_id: "p-approval" }),
        // Ny henvendelse med et svar-udkast, der venter: intet er sendt endnu.
        action("a2", "reply_draft", "pending_approval", { lead_id: "l-new-draft" }),
        // Henvendelse, vi har svaret (godkendt), uden tilbud endnu.
        action("a3", "reply_draft", "approved", { lead_id: "l-talking" }),
        // Kundens svar i tråden er gemt som en ny henvendelse; det er ikke en handel for sig.
        action("a4", "reply_to_question", "pending_approval", { lead_id: "l-talking" }, { inboxItemId: "l-talking-reply" }),
        // Kunden har takket nej i tråden.
        action("a5", "reply_draft", "approved", { lead_id: "l-declined" }),
        action("a6", "status_update", "approved", { lead_id: "l-declined" }, { inboxItemId: "l-declined-reply" }),
      ],
      leads: [
        inbox("l-new"),
        inbox("l-new-draft"),
        inbox("l-talking", { processed: true }),
        inbox("l-talking-reply"),
        inbox("l-declined", { processed: true }),
        inbox("l-declined-reply", { processed: true }),
        inbox("l-approval", { processed: true, projectId: "p-approval", quoteId: "q-approval" }),
        // Klaret i chatten uden agenten: ikke en handel.
        inbox("l-handled", { processed: true }),
      ],
      responses: [inbox("r1", { classification: "quote_response", quoteId: "q-neg", receivedAt: "2026-11-06T08:00:00Z", parsedData: { response_type: "negotiation" } })],
      externalRefs: new Map([["p-erp", { system: "ordrestyring", caseId: "12", caseNumber: "2026-012", debtorId: null, syncedAt: "2026-11-04T08:00:00Z" }]]),
      erpQuotes: [{ source: "ordrestyring", id: "9", number: "2026-031", title: "Carport", status: "Tilbud", budget: 30_000, customer: "Holm", department: null, leaders: [] }],
      ...over,
    };
  }

  it("placerer handlerne efter agentens flow", () => {
    const cards = pipelineCards(input(), periodRange("12m", NOW), NOW);
    const phase = (id: string) => cards.find((c) => c.id === id)?.phase;
    expect(phase("l-new")).toBe("lead");
    expect(phase("l-new-draft")).toBe("lead");
    expect(phase("l-talking")).toBe("in_progress");
    expect(phase("l-talking-reply")).toBeUndefined();
    expect(phase("l-declined")).toBe("lost");
    expect(phase("l-declined-reply")).toBeUndefined();
    expect(phase("l-handled")).toBeUndefined();
    // Henvendelsen, der er blevet til et tilbud, er én handel: tilbuddet.
    expect(phase("l-approval")).toBeUndefined();
    expect(phase("q-approval")).toBe("approval");
    expect(phase("q-sent")).toBe("sent");
    expect(phase("q-neg")).toBe("negotiation");
    expect(phase("q-won")).toBe("won");
    expect(phase("q-old")).toBe("lost");
    expect(cards.find((c) => c.id === "ordrestyring:9")).toMatchObject({ phase: "sent", number: "2026-031", amount: 30_000 });
  });

  it("sendt tilbud med en sag i sagssystemet står i Vundet med projektmarkering", () => {
    const cards = pipelineCards(input(), periodRange("12m", NOW), NOW);
    expect(cards.find((c) => c.id === "q-erp")).toMatchObject({ phase: "won", convertedToProject: true, projectId: "p-erp", erpCase: "Ordrestyring.dk 2026-012", decidedOn: "2026-11-04" });
    expect(cards.find((c) => c.id === "q-won")).toMatchObject({ convertedToProject: true, erpCase: null });
    expect(cards.find((c) => c.id === "q-sent")).toMatchObject({ convertedToProject: false });
  });

  it("Til godkendelse er præcis de tilbudsmails, der venter på Godkendelser-siden", () => {
    const data = input();
    const approvals = pipelineCards(data, periodRange("12m", NOW), NOW).filter((c) => c.phase === "approval").map((c) => c.id);
    const pendingQuotes = (data.actions as { actionType: string; status: string; relatedIds: { quote_id?: string } }[])
      .filter((a) => a.actionType === "quote_send" && a.status === "pending_approval")
      .map((a) => a.relatedIds.quote_id);
    expect(approvals).toEqual(pendingQuotes);
  });

  it("nøgletal: pipelineværdi, vinderrate ud fra tavlen, dage til afsendelse og frister", () => {
    const range = periodRange("12m", NOW);
    const data = input();
    const kpis = quoteKpis(data, pipelineCards(data, range, NOW), range, NOW);
    // Aktive: q-approval, q-sent, q-neg og Ordrestyring-tilbuddet (in_progress-henvendelsen har intet beløb).
    expect(kpis.pipelineValue).toEqual({ value: 180_000, count: 5 });
    // Sendt i perioden: q-sent, q-neg, q-erp (vundet), q-won (vundet), q-old (tabt).
    expect(kpis.winRate).toMatchObject({ won: 2, decided: 3, value: 66.7 });
    expect(kpis.dueSoon).toEqual({ value: 1, overdue: 0 });
  });
});

describe("indsigter", () => {
  it("forfaldne fakturaer, sager over budget og ufaktureret arbejde, advarsler først", () => {
    const data = erp({
      invoices: [
        invoice({ state: "overdue", dueDate: "2026-09-27", gross: 12_500 }),
        invoice({ source: "ordrestyring", caseId: "5", net: 60_000, state: "paid" }),
      ],
      cases: [{ source: "ordrestyring", id: "5", number: "2026-010", title: "Tagudskiftning", status: "Igangværende", budget: 50_000, customer: null, department: null, leaders: [] }],
    });
    const unbilled = [{ id: "p1", title: "Køkken", status: "afsluttet", customer: null, amount: 80_000, daysSinceCompleted: 12 }];
    const economy = economyFrom(data, periodRange("12m", NOW), unbilled, NOW);
    const insights = insightsFrom(economy, data, [], 2);
    expect(insights.map((i) => [i.id, i.tone])).toEqual([
      ["overdue", "warning"],
      ["case-over-budget", "warning"],
      ["unbilled", "info"],
      ["approvals", "info"],
    ]);
    expect(insights[0]!.text).toBe("1 faktura er forfalden for i alt 12.500 kr. Den ældste er 45 dage over forfald.");
    expect(insights[1]!.text).toContain("20 % over budgettet");
    expect(insights.every((i) => i.prompt.length > 0)).toBe(true);
  });

  it("ingen indsigter uden data", () => {
    const economy = economyFrom(erp({ sources: [] }), periodRange("12m", NOW), null, NOW);
    expect(insightsFrom(economy, erp({ sources: [] }), [], 0)).toEqual([]);
  });
});

describe("afdelings- og lederfiltre", () => {
  const erpCase = (id: string, department: string | null, leaders: string[], source = "ordrestyring") =>
    ({ source, id, number: `S-${id}`, title: `Sag ${id}`, status: "Igangværende", budget: null, customer: null, department, leaders }) as const;
  const data = () =>
    erp({
      sources: [{ key: "economic", name: "e-conomic", ok: true }, { key: "ordrestyring", name: "Ordrestyring.dk", ok: true }],
      cases: [erpCase("1", "Tag", ["Anders Mester"]), erpCase("2", "Bad", ["Bo Svend", "Anders Mester"]), erpCase("3", "tag", ["Carl"], "minuba"), erpCase("4", null, [])],
      invoices: [
        invoice({ source: "economic", net: 99_000 }),
        invoice({ source: "ordrestyring", caseId: "1", net: 10_000 }),
        invoice({ source: "ordrestyring", caseId: "2", net: 20_000 }),
        invoice({ source: "minuba", caseId: "3", net: 30_000 }),
      ],
      costs: [{ source: "minuba", supplier: "Stark", date: "2026-10-02", net: 12_000, caseId: "3" }],
      hasCostSource: true,
    });

  it("valgmulighederne udledes af sagerne, samme navn i to systemer er ét valg", () => {
    expect(availableFilters(data())).toEqual({
      departments: [
        { value: "Bad", cases: 1 },
        { value: "Tag", cases: 2 },
      ],
      leaders: [
        { value: "Anders Mester", cases: 2 },
        { value: "Bo Svend", cases: 1 },
        { value: "Carl", cases: 1 },
      ],
    });
    expect(availableFilters(erp())).toEqual({ departments: [], leaders: [] });
  });

  it("filtrerer fakturaer og omkostninger via sagen; regnskabets fakturaer udelades", () => {
    expect(caseMatches({ department: "TAG", leaders: [] }, { department: "tag", leader: null })).toBe(true);
    const tag = filterErpData(data(), { department: "Tag", leader: null });
    expect(tag.invoices.map((i) => i.net)).toEqual([10_000, 30_000]);
    expect(tag.costs).toHaveLength(1);
    const anders = filterErpData(data(), { department: null, leader: "anders mester" });
    expect(anders.invoices.map((i) => i.net)).toEqual([10_000, 20_000]);
    expect(filterErpData(data(), { department: "Tag", leader: "Bo Svend" }).invoices).toEqual([]);
    expect(filterErpData(data(), { department: null, leader: null })).toEqual(data());
  });

  it("økonomien for et filter: tal fra sagssystemet, en note om regnskabet, og tom ved intet match", () => {
    const range = periodRange("12m", NOW);
    const filter = { department: "Tag", leader: null };
    const economy = economyFrom(filterErpData(data(), filter), range, null, NOW, { filter, excludesAccounting: true });
    expect(economy.kpis.revenue.value).toBe(40_000);
    expect(economy.kpis.contribution.value).toBe(28_000);
    expect(economy.filter).toMatchObject({ active: true, empty: false, note: expect.stringContaining("regnskabssystemet") });
    const none = { department: "Køkken", leader: null };
    expect(economyFrom(filterErpData(data(), none), range, null, NOW, { filter: none, excludesAccounting: true }).filter.empty).toBe(true);
  });

  it("Absalo-sager matcher via koblingen til sagssystemet", async () => {
    fake.db = new FakeDatabase();
    const [p1, p2] = fake.db.seed("construction.projects", [
      { org_id: ORG_A, title: "Nyt tag", status: "accepteret", external_ref: { system: "ordrestyring", case_id: "1" } },
      { org_id: ORG_A, title: "Bad", status: "accepteret", external_ref: { system: "ordrestyring", case_id: "2" } },
      { org_id: ORG_A, title: "Uden kobling", status: "ny" },
    ]);
    expect(await matchingProjectIds(ORG_A, data(), { department: "Tag", leader: null })).toEqual(new Set([p1!.id]));
    expect(await matchingProjectIds(ORG_A, data(), { department: null, leader: "Anders Mester" })).toEqual(new Set([p1!.id, p2!.id]));
    expect(await matchingProjectIds(ORG_A, data(), { department: null, leader: null })).toBeNull();
  });
});

// ---------- Endpoints ----------

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const app = express();
  app.use(cookieParser());
  app.use(overviewRouter);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

const api = (path: string, user: string | null) => fetch(`${baseUrl}${path}`, { headers: user ? { cookie: `session=${createSessionToken(user)}` } : {} });
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const dateDaysAgo = (days: number) => daysAgo(days).slice(0, 10);

beforeEach(() => {
  clearErpCache();
  fake.db = new FakeDatabase();
  fake.db.seed("organizations", [
    { id: ORG_A, name: "Firma A", theme: {} },
    { id: ORG_B, name: "Firma B", theme: {} },
  ]);
  fake.db.seed("users", [
    { email: USER_A, role: "user", active: true, org_id: ORG_A },
    { email: USER_B, role: "user", active: true, org_id: ORG_B },
  ]);
});

describe("GET /api/overview/*", () => {
  it("økonomi fra de synkroniserede fakturaer, kun egen organisation", async () => {
    fake.db.seed("sync.contacts", [{ org_id: ORG_A, source: "economic", external_id: "42", name: "Hansen Byg ApS" }]);
    fake.db.seed("sync.invoices", [
      { org_id: ORG_A, source: "economic", external_id: "1", contact_external_id: "42", invoice_number: "1", status: "paid", amount: 12_500, currency: "DKK", invoice_date: dateDaysAgo(20), due_date: dateDaysAgo(5), raw_data: { netAmount: 10_000 } },
      { org_id: ORG_A, source: "economic", external_id: "2", contact_external_id: "42", invoice_number: "2", status: "sent", amount: 6_250, currency: "DKK", invoice_date: dateDaysAgo(50), due_date: dateDaysAgo(40), raw_data: { netAmount: 5_000 } },
      { org_id: ORG_B, source: "economic", external_id: "3", invoice_number: "3", status: "paid", amount: 99_999, currency: "DKK", invoice_date: dateDaysAgo(10), raw_data: { netAmount: 80_000 } },
    ]);
    const res = await api("/api/overview/economy?period=quarter", USER_A);
    expect(res.status).toBe(200);
    const economy = await res.json();
    expect(economy.connected).toBe(true);
    expect(economy.kpis.revenue).toMatchObject({ value: 15_000, sources: ["e-conomic"] });
    expect(economy.kpis.overdue).toMatchObject({ value: 6_250, count: 1, oldestDays: 40 });
    expect(economy.kpis.contribution.value).toBeNull();
    expect(economy.aging.find((b: { key: string }) => b.key === "d31_60")).toMatchObject({ count: 1, amount: 6_250 });
    expect(economy.unbilled).toEqual([]);

    const insights = await (await api("/api/overview/insights?period=quarter", USER_A)).json();
    expect(insights.insights.map((i: { id: string }) => i.id)).toContain("overdue");
  });

  it("tilbud fra Absalos sager og henvendelser", async () => {
    const [c] = fake.db.seed("construction.customers", [{ org_id: ORG_A, name: "Mette Jensen" }]);
    const [p] = fake.db.seed("construction.projects", [{ org_id: ORG_A, customer_id: c!.id, title: "Nyt tag", status: "tilbud_sendt", source: "inbox", deadline: dateDaysAgo(-3) }]);
    const [q] = fake.db.seed("construction.quotes", [{ org_id: ORG_A, project_id: p!.id, version: 1, status: "sendt", total_amount: 84_000, sent_at: daysAgo(2), created_at: daysAgo(4) }]);
    fake.db.seed("construction.quote_items", [{ quote_id: q!.id, description: "Tag", fixed_price: 84_000 }]);
    fake.db.seed("inbox_items", [{ org_id: ORG_A, outlook_message_id: "m1", classification: "lead", from_name: "Lars Holm", subject: "Carport", processed: false }]);

    const quotes = await (await api("/api/overview/quotes", USER_A)).json();
    const phase = (key: string) => quotes.phases.find((p: { key: string }) => p.key === key);
    expect(phase("sent").cards).toMatchObject([{ title: "Nyt tag", customer: "Mette Jensen", amount: 84_000, byAgent: true }]);
    expect(phase("lead").cards).toMatchObject([{ title: "Carport", customer: "Lars Holm" }]);
    expect(quotes.kpis.pipelineValue).toEqual({ value: 84_000, count: 1 });
    expect(quotes.kpis.dueSoon.value).toBe(1);
    expect(quotes.kpis.avgDaysToSend.value).toBe(2);
  });

  it("uden tilkoblede systemer: tomme tal og ingen indsigter", async () => {
    const economy = await (await api("/api/overview/economy", USER_B)).json();
    expect(economy).toMatchObject({ connected: false, monthly: null, aging: null, unbilled: null });
    expect(economy.period.key).toBe("12m");
    expect(await (await api("/api/overview/insights", USER_B)).json()).toEqual({ connected: false, filtered: false, insights: [] });
  });

  it("filtre: ingen valgmuligheder uden sagssystem, og et filter udelader regnskabets fakturaer", async () => {
    fake.db.seed("sync.invoices", [{ org_id: ORG_A, source: "economic", external_id: "1", invoice_number: "1", status: "paid", amount: 12_500, currency: "DKK", invoice_date: dateDaysAgo(20), raw_data: { netAmount: 10_000 } }]);
    expect(await (await api("/api/overview/filters", USER_A)).json()).toEqual({ departments: [], leaders: [] });
    const filtered = await (await api("/api/overview/economy?period=12m&department=Tag", USER_A)).json();
    expect(filtered.filter).toMatchObject({ department: "Tag", leader: null, active: true, empty: true, note: expect.any(String) });
    expect(filtered.kpis.revenue.value).toBeNull();
    const quotes = await (await api("/api/overview/quotes?leader=Anders", USER_A)).json();
    expect(quotes.filter).toMatchObject({ active: true, empty: true });
    const insights = await (await api("/api/overview/insights?department=Tag", USER_A)).json();
    expect(insights).toMatchObject({ filtered: true, insights: [] });
  });

  it("kræver login og en gyldig periode", async () => {
    expect((await api("/api/overview/economy", null)).status).toBe(401);
    expect((await api("/api/overview/quotes?period=år", USER_A)).status).toBe(400);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";

// Minuba-connectoren: REST-klienten (ApiKey og AuthKey på alle kald, offset/limit-paginering, fejl, Retry-After),
// auth-wrapperen (demo mode, to nøgler, gem og test) og alle tools i demo mode. Databasen er in-memory, og fetch er mocket,
// så intet sendes til app.minuba.dk.

const fake = vi.hoisted(() => ({ db: null as unknown as FakeDatabase }));
vi.mock("../db/supabase.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/supabase.js")>()),
  supabase: () => fake.db.client(),
  constructionDb: () => fake.db.client("construction"),
  syncDb: () => fake.db.client("sync"),
}));

const { MinubaClient, MINUBA_API, minubaHeaders, pageOf } = await import("../connectors/minuba/client.js");
const { createMinubaApi, isDemoMode, keyMode, saveMinubaConnection, testMinubaKeys } = await import("../connectors/minuba/auth.js");
const { DEMO_COMPANY_NAME } = await import("../connectors/minuba/mock-data.js");
const { MinubaApiError } = await import("../connectors/minuba/types.js");
const { minubaTools } = await import("../connectors/minuba/tools.js");
const { danishDate } = await import("../lib/listing.js");
const { allTools, toolsFor } = await import("../tools/registry.js");
const { getConnectorStatus } = await import("../db/users.js");

const ORG = "00000000-0000-0000-0000-00000000000c";
const USER = "kim@demo-vvs.dk";
const OTHER = "susanne@demo-vvs.dk";

const tool = (name: string) => minubaTools.find((t) => t.name === name)!;
const run = async (name: string, input: unknown = {}, userId = USER) => JSON.parse(await tool(name).run({ userId, accessToken: async () => "" }, input));

function seed(enabled: string[] = ["minuba"]) {
  fake.db.seed("organizations", [{ id: ORG, name: "Demo VVS", slug: "demo-vvs", plan: "professional", active: true, enabled_personal_connectors: enabled }]);
  fake.db.seed("users", [
    { email: USER, role: "org_admin", active: true, org_id: ORG },
    { email: OTHER, role: "user", active: true, org_id: ORG },
  ]);
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const LIVE = { apiKey: "mb_api_123", authKey: "mb_auth_456" };

beforeEach(() => {
  fake.db = new FakeDatabase();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("REST-klienten", () => {
  it("sender ApiKey og AuthKey på alle kald mod app.minuba.dk/api", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return json([{ id: 1, orderNumber: "20260101" }]);
    });
    const client = new MinubaClient("mb_api_123", "mb_auth_456");
    expect(client.demo).toBe(false);
    expect(client.headers).toEqual({ ApiKey: "mb_api_123", AuthKey: "mb_auth_456", "Content-Type": "application/json", Accept: "application/json" });
    expect(minubaHeaders("a", "b")).toMatchObject({ ApiKey: "a", AuthKey: "b" });

    expect(await client.orders()).toEqual([{ id: 1, orderNumber: "20260101" }]);
    await client.orderById(7);
    expect(calls.map((c) => c.url)).toEqual([`${MINUBA_API}Order?offset=0&limit=100`, `${MINUBA_API}Order/7`]);
    for (const call of calls) expect(call.init).toMatchObject({ method: "GET", headers: { ApiKey: "mb_api_123", AuthKey: "mb_auth_456" } });
  });

  it("paginerer med offset/limit, til en side er kort eller total er nået", async () => {
    const offsets: number[] = [];
    vi.stubGlobal("fetch", async (url: URL) => {
      const offset = Number(new URL(url).searchParams.get("offset"));
      offsets.push(offset);
      const items = Array.from({ length: offset < 200 ? 100 : 30 }, (_, i) => ({ id: offset + i + 1 }));
      return json({ items, total: 230 });
    });
    expect(await new MinubaClient("a", "b").customers()).toHaveLength(230);
    expect(offsets).toEqual([0, 100, 200]);
  });

  it("forstår både rene lister og objekter med items/data og total", () => {
    expect(pageOf([{ id: 1 }])).toEqual({ items: [{ id: 1 }], total: null });
    expect(pageOf({ data: [{ id: 1 }], totalCount: 9 })).toEqual({ items: [{ id: 1 }], total: 9 });
    expect(pageOf({ results: [], count: 0 })).toEqual({ items: [], total: 0 });
    expect(pageOf(null)).toEqual({ items: [], total: null });
  });

  it("oversætter fejlsvar til MinubaApiError og giver null ved 404 på ét opslag", async () => {
    vi.stubGlobal("fetch", async () => json({ message: "Invalid AuthKey" }, 401));
    expect(await new MinubaClient("a", "b").orders().catch((e: unknown) => e)).toMatchObject({ status: 401, message: "Invalid AuthKey" });
    expect(await new MinubaClient("a", "b").orders().catch((e: unknown) => e)).toBeInstanceOf(MinubaApiError);

    vi.stubGlobal("fetch", async () => new Response("Not found", { status: 404 }));
    expect(await new MinubaClient("a", "b").invoiceById(99)).toBeNull();
  });

  it("venter Retry-After ved 429 og prøver igen", async () => {
    let attempts = 0;
    vi.stubGlobal("fetch", async () => (++attempts < 2 ? new Response("", { status: 429, headers: { "retry-after": "3" } }) : json([{ id: 5 }])));
    const waits: number[] = [];
    const client = new MinubaClient("a", "b", { sleep: async (ms) => void waits.push(ms) });
    expect(await client.users()).toEqual([{ id: 5 }]);
    expect(waits).toEqual([3000]);
  });
});

describe("auth-wrapperen", () => {
  it("er i demo mode uden nøgler, kræver begge for live og afviser kun én", () => {
    expect(keyMode({ apiKey: null, authKey: null })).toBe("demo");
    expect(keyMode({ apiKey: "demo", authKey: " " })).toBe("demo");
    expect(keyMode(LIVE)).toBe("live");
    expect(keyMode({ apiKey: "mb_api_123", authKey: null })).toBe("incomplete");
    expect(isDemoMode({ apiKey: null, authKey: null })).toBe(true);
    expect(createMinubaApi({ apiKey: null, authKey: null }).demo).toBe(true);
    expect(createMinubaApi(LIVE)).toBeInstanceOf(MinubaClient);
  });

  it("tester demo mode uden at kalde nettet, afviser én nøgle og tester to nøgler med ét kald", async () => {
    const fetchMock = vi.fn(async () => json([]));
    vi.stubGlobal("fetch", fetchMock);
    expect(await testMinubaKeys({ apiKey: null, authKey: null })).toEqual({ success: true, demo: true, message: "Demo mode aktiv — forbundet med eksempeldata", companyName: DEMO_COMPANY_NAME });
    expect(await testMinubaKeys({ apiKey: "mb_api_123", authKey: null })).toMatchObject({ success: false, message: expect.stringContaining("både ApiKey og AuthKey") });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await testMinubaKeys(LIVE)).toMatchObject({ success: true, demo: false });
    expect(String((fetchMock.mock.calls[0] as unknown as [URL])[0])).toBe(`${MINUBA_API}Order?offset=0&limit=1`);
  });

  it("gemmer begge nøgler krypteret og demo mode uden nøgler, og viser det i forbindelsesstatus", async () => {
    seed();
    vi.stubEnv("SQL_ENCRYPTION_KEY", "test-nøgle");
    vi.stubGlobal("fetch", async () => json([]));
    await saveMinubaConnection(OTHER, LIVE);
    await saveMinubaConnection(USER, { apiKey: null, authKey: null });
    const rows = fake.db.rows("minuba_connections");
    const live = rows.find((r) => r.user_id === OTHER)!;
    expect(live.api_key).not.toContain("mb_api_123");
    expect(live.auth_key).not.toContain("mb_auth_456");
    expect(rows.find((r) => r.user_id === USER)).toMatchObject({ api_key: null, auth_key: null, company_name: DEMO_COMPANY_NAME });

    const status = await getConnectorStatus([USER, OTHER]);
    expect(status.get(USER)!.minuba).toEqual({ connected: true, companyName: DEMO_COMPANY_NAME, demo: true });
    expect(status.get(OTHER)!.minuba).toMatchObject({ connected: true, demo: false });
  });

  it("gemmer ikke nøgler, Minuba afviser, eller en halv forbindelse", async () => {
    vi.stubGlobal("fetch", async () => json({ message: "Unauthorized" }, 401));
    expect(await saveMinubaConnection(USER, LIVE)).toMatchObject({ success: false, message: expect.stringContaining("afviste") });
    expect(await saveMinubaConnection(USER, { apiKey: null, authKey: "mb_auth_456" })).toMatchObject({ success: false });
    expect(fake.db.rows("minuba_connections")).toHaveLength(0);
  });
});

describe("registrering", () => {
  it("har 19 læsende tools med minuba-præfiks i registry, og alle toolnavne er unikke", () => {
    expect(minubaTools).toHaveLength(19);
    expect(minubaTools.every((t) => t.annotations.readOnlyHint === true && t.name.includes("_minuba_"))).toBe(true);
    expect(allTools.filter((t) => t.connector === "minuba").map((t) => t.name)).toEqual(minubaTools.map((t) => t.name));
    expect(new Set(allTools.map((t) => t.name)).size).toBe(allTools.length);
  });

  it("vises kun, når organisationen har slået Minuba til", () => {
    expect(toolsFor(["ordrestyring"]).some((t) => t.connector === "minuba")).toBe(false);
    expect(toolsFor(["minuba"]).filter((t) => t.connector === "minuba")).toHaveLength(19);
  });
});

describe("tools i demo mode", () => {
  beforeEach(() => {
    seed();
    fake.db.seed("minuba_connections", [{ user_id: USER, api_key: null, auth_key: null, company_name: DEMO_COMPANY_NAME }]);
    // Demo mode må aldrig kalde nettet.
    vi.stubGlobal("fetch", async () => {
      throw new Error("fetch i demo mode");
    });
  });

  it("list_minuba_orders viser VVS-ordrer i alle faser og kan filtrere og paginere", async () => {
    const all = await run("list_minuba_orders", { limit: 100 });
    expect(all.demo).toContain("Demo mode");
    expect(all.total).toBe(9);
    expect(new Set(all.items.map((o: { state: string }) => o.state))).toEqual(new Set(["closed", "completed", "started", "delayed", "proposal", "new"]));
    expect(all.items.map((o: { title: string }) => o.title)).toEqual(expect.arrayContaining(["Fjernvarmetilslutning", "Gulvvarme-installation, 64 m²", "Legionella-sikring, varmtvandsanlæg"]));

    const started = await run("list_minuba_orders", { state: "started" });
    expect(started.total).toBe(3);
    expect(started.items.every((o: { stateLabel: string }) => o.stateLabel === "I gang")).toBe(true);
    expect(await run("list_minuba_orders", { limit: 4 })).toMatchObject({ count: 4, nextOffset: 4 });
  });

  it("get_minuba_order viser kunde, medarbejdere, ekstraarbejde og økonomi med dækningsbidrag, og fejler på ukendt id", async () => {
    const order = await run("get_minuba_order", { orderId: 4 });
    expect(order).toMatchObject({ title: "Vandskade-udbedring, café", client: { name: "Café Amagerbro ApS", city: "København S" } });
    expect(order.extraWork.map((a: { title: string }) => a.title)).toEqual(["Fundet skjult rørskade i væg — ny stigstreng"]);
    expect(order.economics.contributionMargin).toBeCloseTo(order.economics.registeredSales - order.economics.registeredCost, 2);
    expect(order.economics.contributionMarginPct).toBeGreaterThan(30);
    await expect(run("get_minuba_order", { orderId: 999 })).rejects.toThrow("findes ikke");
  });

  it("get_minuba_order_summary følger prisgrundlaget: fast pris plus ekstraarbejde", async () => {
    const summary = await run("get_minuba_order_summary", { orderId: 6 });
    expect(summary.order).toMatchObject({ priceBasis: "ENTERPRISE", fixedPrice: 168_000, stateLabel: "Forsinket" });
    expect(summary.expectedRevenue).toBeCloseTo(168_000 + summary.extraWork.amount, 2);
    expect(summary.budgetUsedPct).toBeGreaterThan(0);
    expect(summary.workNotInvoiced).toBeGreaterThan(0);
  });

  it("søger ordrer og kunder på tværs af navn, bydel, CVR og telefon", async () => {
    const valby = await run("search_minuba_orders", { query: "valby" });
    expect(valby.items.map((o: { client: string }) => o.client)).toEqual(expect.arrayContaining(["Lone og Jesper Kristensen"]));
    expect((await run("search_minuba_clients", { query: "42701533" })).items.map((c: { name: string }) => c.name)).toEqual(["Bente Hald"]);
    expect((await run("search_minuba_clients", { query: "29371846" })).items[0].name).toBe("A/B Rentemestervej 40");
    const client = await run("get_minuba_client", { clientId: 205 });
    expect(client.orders.map((o: { title: string }) => o.title)).toEqual(expect.arrayContaining(["Brugsvandscirkulation, opgang A–C", "Legionella-sikring, varmtvandsanlæg"]));
    expect(client.invoices.overdueInclVat).toBeGreaterThan(0);
  });

  it("timer summeres pr. medarbejder og stemmer med listen; ugens timer er ikke godkendt endnu", async () => {
    const summary = await run("get_minuba_timesheet_summary", { groupBy: "user" });
    expect(summary.groups.map((g: { role: string }) => g.role)).toEqual(expect.arrayContaining(["Mester", "Svend", "Lærling"]));
    expect(summary.groups.some((g: { role: string }) => g.role === "Kontor")).toBe(false);
    expect((await run("list_minuba_timesheet_entries", {})).totalHours).toBe(summary.totalHours);
    const approved = await run("list_minuba_timesheet_entries", { approved: true });
    const unapproved = await run("list_minuba_timesheet_entries", { approved: false });
    expect(approved.total + unapproved.total).toBe((await run("list_minuba_timesheet_entries", {})).total);
  });

  it("udgiftslinjer har VVS-materialer med kost- og salgspris og summeres pr. ordre", async () => {
    const pex = await run("list_minuba_expense_lines", { type: "material", search: "pex" });
    expect(pex.items.every((l: { costPrice: number; salesPrice: number }) => l.salesPrice > l.costPrice)).toBe(true);
    expect(pex.count).toBeGreaterThan(0);
    const summary = await run("get_minuba_expense_summary", {});
    const all = await run("list_minuba_expense_lines", { limit: 100 });
    expect(summary.sales).toBeCloseTo(all.totalSales, 2);
    expect(summary.contributionMargin).toBeGreaterThan(0);
  });

  it("fakturaer: a conto og slutfakturaer, forfaldne med kontaktoplysninger", async () => {
    const invoices = await run("list_minuba_invoices", { limit: 100 });
    expect(new Set(invoices.items.map((i: { status: string }) => i.status))).toEqual(new Set(["Kladde", "Eksporteret", "Betalt", "Forfalden"]));
    const overdue = await run("get_minuba_overdue_invoices");
    expect(overdue.count).toBe(2);
    expect(overdue.items.every((i: { overdueDays: number; contact: { phone: string } }) => i.overdueDays > 0 && i.contact.phone)).toBe(true);
    expect((await run("list_minuba_invoices", { status: "Forfalden" })).total).toBe(2);

    // Slutfakturaen på en ordre efter forbrug har arbejdsløn, materialer, ekstraarbejde og fradrag for a conto.
    const final = invoices.items.find((i: { type: string; orderId: number }) => i.type === "Slutfaktura" && i.orderId === 1);
    const detail = await run("get_minuba_invoice", { invoiceId: final.id });
    expect(detail.lines.some((l: { description: string }) => l.description.startsWith("Ekstraarbejde:"))).toBe(true);
    expect(detail.lines.some((l: { total: number }) => l.total < 0)).toBe(true);
  });

  it("ekstraarbejde, kalkulation og leverandørfakturaer", async () => {
    const activities = await run("list_minuba_activities");
    expect(activities.count).toBe(5);
    expect(activities.items.some((a: { title: string }) => a.title.includes("skjult rørskade"))).toBe(true);
    expect(Object.keys(activities.byStatus)).toEqual(expect.arrayContaining(["Registreret", "Godkendt af kunde", "Faktureret"]));

    const calculation = await run("get_minuba_calculation", { orderId: 7 });
    expect(calculation.order.stateLabel).toBe("Tilbud");
    expect(calculation.totals.sales).toBe(32 * 610 + 64_000 + 13_200 + 5_800);
    expect(calculation.totals.contributionMarginPct).toBeGreaterThan(0);
    expect(calculation.budget.map((b: { type: string }) => b.type)).toEqual(["Arbejdsløn", "Materialer"]);

    const suppliers = await run("list_minuba_supplier_invoices");
    expect(suppliers.suppliers.map((s: { supplier: string }) => s.supplier)).toEqual(expect.arrayContaining(["Brødrene Dahl", "Sanistål", "Ahlsell"]));
    expect((await run("list_minuba_supplier_invoices", { supplier: "dahl" })).items.every((i: { supplierName: string }) => i.supplierName === "Brødrene Dahl")).toBe(true);
  });

  it("medarbejdere og overblik med ekstraarbejdets andel og timer denne uge", async () => {
    const users = await run("list_minuba_users");
    expect(users.items.map((u: { role: string }) => u.role).sort()).toEqual(["Kontor", "Lærling", "Mester", "Svend", "Svend"]);

    const overview = await run("get_minuba_business_overview");
    expect(overview.date).toBe(danishDate(new Date()));
    expect(overview.orders).toMatchObject({ proposals: 1, new: 1, active: 4, delayed: 1, completed: 1, closed: 2 });
    expect(overview.overdueInvoices.count).toBe(2);
    expect(overview.workNotInvoiced.total).toBeGreaterThan(0);
    expect(overview.extraWork.shareOfRegisteredPct).toBeGreaterThan(0);
    expect(overview.openProposals.salesExclVat).toBeGreaterThan(80_000);
  });

  it("kræver at organisationen har slået Minuba til og at brugeren har forbundet", async () => {
    fake.db = new FakeDatabase();
    seed(["outlook"]);
    await expect(run("list_minuba_orders")).rejects.toThrow("ikke aktiveret Minuba");

    fake.db = new FakeDatabase();
    seed();
    await expect(run("list_minuba_orders")).rejects.toThrow("Ingen Minuba-forbindelse");
  });
});

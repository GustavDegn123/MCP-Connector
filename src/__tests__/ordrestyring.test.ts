import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";

// Ordrestyring.dk-connectoren: GraphQL-klienten (Bearer-header, cursor-paginering, fejl i errors, Retry-After), auth-wrapperen
// (demo mode, gem og test) og alle tools i demo mode. Databasen er in-memory, og fetch er mocket, så intet sendes til
// graphql.ordrestyring.dk.

const fake = vi.hoisted(() => ({ db: null as unknown as FakeDatabase }));
vi.mock("../db/supabase.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/supabase.js")>()),
  supabase: () => fake.db.client(),
  constructionDb: () => fake.db.client("construction"),
  syncDb: () => fake.db.client("sync"),
}));

const { OrdrestyringClient, ORDRESTYRING_GRAPHQL, ordrestyringHeaders } = await import("../connectors/ordrestyring/client.js");
const { danishDate, retryDelayMs } = await import("../lib/listing.js");
const { createOrdrestyringClient, isDemoMode, saveOrdrestyringConnection, testOrdrestyringToken } = await import("../connectors/ordrestyring/auth.js");
const { DEMO_COMPANY_NAME } = await import("../connectors/ordrestyring/mock-data.js");
const { OrdrestyringApiError } = await import("../connectors/ordrestyring/types.js");
const { ordrestyringTools } = await import("../connectors/ordrestyring/tools.js");
const { allTools, toolsFor } = await import("../tools/registry.js");
const { getConnectorStatus } = await import("../db/users.js");

const ORG = "00000000-0000-0000-0000-00000000000b";
const USER = "mikkel@demo-toemrer.dk";
const OTHER = "camilla@demo-toemrer.dk";

const tool = (name: string) => ordrestyringTools.find((t) => t.name === name)!;
const run = async (name: string, input: unknown = {}, userId = USER) => JSON.parse(await tool(name).run({ userId, accessToken: async () => "" }, input));

function seed(enabled: string[] = ["ordrestyring"]) {
  fake.db.seed("organizations", [{ id: ORG, name: "Demo Tømrer", slug: "demo-toemrer", plan: "professional", active: true, enabled_personal_connectors: enabled }]);
  fake.db.seed("users", [
    { email: USER, role: "org_admin", active: true, org_id: ORG },
    { email: OTHER, role: "user", active: true, org_id: ORG },
  ]);
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const noSleep = { sleep: async () => {} };

beforeEach(() => {
  fake.db = new FakeDatabase();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("GraphQL-klienten", () => {
  it("sender en POST med Bearer-token og variabler til graphql.ordrestyring.dk", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return json({ data: { cases: { items: [{ id: 1, caseNumber: "2026-001" }], nextCursor: null } } });
    });
    const client = new OrdrestyringClient("os_live_123");
    expect(client.demo).toBe(false);
    expect(client.headers).toEqual({ Authorization: "Bearer os_live_123", "Content-Type": "application/json", Accept: "application/json" });
    expect(ordrestyringHeaders("x").Authorization).toBe("Bearer x");

    expect(await client.cases()).toEqual([{ id: 1, caseNumber: "2026-001" }]);
    expect(calls[0]!.url).toBe(ORDRESTYRING_GRAPHQL);
    expect(calls[0]!.init).toMatchObject({ method: "POST", headers: { Authorization: "Bearer os_live_123" } });
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body.variables).toEqual({ cursor: null, limit: 100 });
    expect(body.query).toContain("cases(pagination: {cursor: $cursor, limit: $limit}");
    expect(body.query).toContain('orderBy: {field: "updatedAt", direction: DESC}');
  });

  it("følger nextCursor, til der ikke er flere sider", async () => {
    const cursors: (string | null)[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const { cursor } = JSON.parse(String(init.body)).variables;
      cursors.push(cursor);
      const pages: Record<string, { items: { id: number }[]; nextCursor: string | null }> = {
        start: { items: [{ id: 1 }, { id: 2 }], nextCursor: "c2" },
        c2: { items: [{ id: 3 }], nextCursor: "c3" },
        c3: { items: [{ id: 4 }], nextCursor: null },
      };
      return json({ data: { debtors: pages[cursor ?? "start"] } });
    });
    const debtors = await new OrdrestyringClient("t").debtors();
    expect(debtors.map((d) => d.id)).toEqual([1, 2, 3, 4]);
    expect(cursors).toEqual([null, "c2", "c3"]);
  });

  it("kaster OrdrestyringApiError ved errors i et 200-svar og oversætter UNAUTHENTICATED til 401", async () => {
    vi.stubGlobal("fetch", async () => json({ data: null, errors: [{ message: "Cannot query field \"budget\" on type \"Case\"" }] }));
    const schemaError = await new OrdrestyringClient("t").cases().catch((e: unknown) => e);
    expect(schemaError).toBeInstanceOf(OrdrestyringApiError);
    expect(schemaError).toMatchObject({ status: 200, message: expect.stringContaining("budget") });

    vi.stubGlobal("fetch", async () => json({ errors: [{ message: "Invalid token", extensions: { code: "UNAUTHENTICATED" } }] }));
    expect(await new OrdrestyringClient("t").cases().catch((e: unknown) => e)).toMatchObject({ status: 401, message: "Invalid token" });

    vi.stubGlobal("fetch", async () => new Response("Bad gateway", { status: 502 }));
    expect(await new OrdrestyringClient("t").cases().catch((e: unknown) => e)).toMatchObject({ status: 502, message: "Bad gateway" });
  });

  it("venter Retry-After ved 429 og prøver igen", async () => {
    let attempts = 0;
    vi.stubGlobal("fetch", async () => (++attempts < 3 ? new Response("", { status: 429, headers: { "retry-after": "2" } }) : json({ data: { users: { items: [{ id: 7 }], nextCursor: null } } })));
    const waits: number[] = [];
    const client = new OrdrestyringClient("t", { sleep: async (ms) => void waits.push(ms) });
    expect(await client.users()).toEqual([{ id: 7 }]);
    expect(waits).toEqual([2000, 2000]);
  });

  it("giver op efter tre retries og kaster 429", async () => {
    const fetchMock = vi.fn(async () => new Response("Too many requests", { status: 429 }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await new OrdrestyringClient("t", noSleep).users().catch((e: unknown) => e)).toMatchObject({ status: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("læser Retry-After som sekunder eller dato og bruger ellers eksponentiel backoff", () => {
    expect(retryDelayMs("5", 0)).toBe(5000);
    expect(retryDelayMs(new Date(10_000).toUTCString(), 0, 4_000)).toBe(6000);
    expect(retryDelayMs("3600", 0)).toBe(60_000);
    expect([0, 1, 2].map((attempt) => retryDelayMs(null, attempt))).toEqual([1000, 2000, 4000]);
  });
});

describe("auth-wrapperen", () => {
  it("er i demo mode uden token eller med tokenet demo", () => {
    for (const token of [null, undefined, "", "   ", "demo", "DEMO"]) expect(isDemoMode(token)).toBe(true);
    expect(isDemoMode("os_live_123")).toBe(false);
    expect(createOrdrestyringClient(null).demo).toBe(true);
    expect(createOrdrestyringClient("demo").demo).toBe(true);
    expect(createOrdrestyringClient("os_live_123")).toBeInstanceOf(OrdrestyringClient);
  });

  it("tester demo mode uden at kalde nettet, og et rigtigt token med ét kald", async () => {
    const fetchMock = vi.fn(async () => json({ data: { cases: { items: [], nextCursor: null } } }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await testOrdrestyringToken(null)).toEqual({ success: true, demo: true, message: "Demo mode aktiv — forbundet med eksempeldata", companyName: DEMO_COMPANY_NAME });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await testOrdrestyringToken("os_live_123")).toMatchObject({ success: true, demo: false });
    expect(JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body)).variables).toEqual({ cursor: null, limit: 1 });
  });

  it("gemmer et rigtigt token krypteret og demo mode uden token, og viser det i forbindelsesstatus", async () => {
    seed();
    vi.stubEnv("SQL_ENCRYPTION_KEY", "test-nøgle");
    vi.stubGlobal("fetch", async () => json({ data: { cases: { items: [], nextCursor: null } } }));
    await saveOrdrestyringConnection(OTHER, "os_live_123");
    await saveOrdrestyringConnection(USER, "demo");
    const rows = fake.db.rows("ordrestyring_connections");
    expect(rows.find((r) => r.user_id === OTHER)!.api_token).not.toContain("os_live_123");
    expect(rows.find((r) => r.user_id === USER)).toMatchObject({ api_token: null, company_name: DEMO_COMPANY_NAME });

    const status = await getConnectorStatus([USER, OTHER]);
    expect(status.get(USER)!.ordrestyring).toEqual({ connected: true, companyName: DEMO_COMPANY_NAME, demo: true });
    expect(status.get(OTHER)!.ordrestyring).toMatchObject({ connected: true, demo: false });
  });

  it("afviser et token, Ordrestyring ikke godkender, uden at gemme det", async () => {
    vi.stubGlobal("fetch", async () => json({ errors: [{ message: "Unauthorized", extensions: { code: "UNAUTHENTICATED" } }] }, 401));
    expect(await saveOrdrestyringConnection(USER, "forkert")).toMatchObject({ success: false, message: expect.stringContaining("afviste") });
    expect(fake.db.rows("ordrestyring_connections")).toHaveLength(0);
  });
});

describe("registrering", () => {
  it("har 18 læsende tools med unikke navne i registry under connectoren ordrestyring", () => {
    expect(ordrestyringTools).toHaveLength(18);
    expect(ordrestyringTools.every((t) => t.annotations.readOnlyHint === true && t.name.includes("ordrestyring"))).toBe(true);
    const registered = allTools.filter((t) => t.connector === "ordrestyring").map((t) => t.name);
    expect(registered).toEqual(ordrestyringTools.map((t) => t.name));
    expect(new Set(allTools.map((t) => t.name)).size).toBe(allTools.length);
  });

  it("vises kun, når organisationen har slået Ordrestyring til", () => {
    expect(toolsFor(["outlook"]).some((t) => t.connector === "ordrestyring")).toBe(false);
    expect(toolsFor(["ordrestyring"]).filter((t) => t.connector === "ordrestyring")).toHaveLength(18);
  });
});

describe("tools i demo mode", () => {
  const year = danishDate(new Date()).slice(0, 4);

  beforeEach(() => {
    seed();
    fake.db.seed("ordrestyring_connections", [{ user_id: USER, api_token: null, company_name: DEMO_COMPANY_NAME }]);
    // Demo mode må aldrig kalde nettet.
    vi.stubGlobal("fetch", async () => {
      throw new Error("fetch i demo mode");
    });
  });

  it("list_ordrestyring_cases viser tømrersager med sagsnumre og kan filtrere og paginere", async () => {
    const all = await run("list_ordrestyring_cases", { limit: 100 });
    expect(all.demo).toContain("Demo mode");
    expect(all.total).toBe(9);
    expect(all.items.map((c: { caseNumber: string }) => c.caseNumber)).toContain(`${year}-001`);
    expect(all.items.map((c: { title: string }) => c.title)).toEqual(expect.arrayContaining(["Badeværelsesrenovering", "Tagudskiftning, nyt tegltag", "Tilbygning 32 m²", "Køkkenombygning"]));

    const running = await run("list_ordrestyring_cases", { status: "igangværende" });
    expect(running.total).toBe(4);
    const firstPage = await run("list_ordrestyring_cases", { limit: 5 });
    expect(firstPage).toMatchObject({ count: 5, nextOffset: 5 });
    expect((await run("list_ordrestyring_cases", { limit: 5, offset: 5 })).count).toBe(4);
  });

  it("get_ordrestyring_case viser kunde, medarbejdere, materialer og økonomi, og fejler på ukendt id", async () => {
    const c = await run("get_ordrestyring_case", { caseId: 3 });
    expect(c).toMatchObject({ caseNumber: `${year}-003`, status: "Igangværende", customer: { name: "Søren Bech", city: "Charlottenlund" } });
    expect(c.assignedUsers.map((u: { role: string }) => u.role)).toEqual(["Mester", "Svend", "Lærling"]);
    expect(c.economics.hours).toBeGreaterThan(0);
    expect(c.economics.registeredValue).toBeCloseTo(c.economics.labourValue + c.economics.materialsValue, 2);
    expect(c.materials.length).toBeGreaterThan(0);
    await expect(run("get_ordrestyring_case", { caseId: 999 })).rejects.toThrow("findes ikke");
  });

  it("søger sager og kunder på tværs af navn, by, CVR og telefon", async () => {
    const hellerup = await run("search_ordrestyring_cases", { query: "hellerup" });
    expect(hellerup.items.map((c: { customer: string }) => c.customer)).toEqual(expect.arrayContaining(["Anne og Peter Lindberg", "Villa Bernstorff ApS"]));
    expect((await run("search_ordrestyring_customers", { query: "22148730" })).items.map((d: { name: string }) => d.name)).toEqual(["Anne og Peter Lindberg"]);
    expect((await run("search_ordrestyring_customers", { query: "39481726" })).items[0].name).toBe("Ejerforeningen Gentoftegade 18");
    const customer = await run("get_ordrestyring_customer", { debtorId: 105 });
    expect(customer.cases.map((c: { title: string }) => c.title)).toEqual(expect.arrayContaining(["Altanprojekt, 6 altaner", "Vinduesudskiftning, 14 vinduer"]));
    expect(customer.invoices.overdueInclVat).toBeGreaterThan(0);
  });

  it("timer summeres pr. medarbejder og stemmer med listen", async () => {
    const summary = await run("get_ordrestyring_hours_summary", { groupBy: "user" });
    expect(summary.groups.map((g: { role: string }) => g.role)).toEqual(expect.arrayContaining(["Mester", "Svend", "Lærling"]));
    expect(summary.groups.some((g: { role: string }) => g.role === "Kontor")).toBe(false);
    const listed = await run("list_ordrestyring_hours", {});
    expect(listed.totalHours).toBe(summary.totalHours);

    const caseHours = await run("list_ordrestyring_hours", { caseId: 4, limit: 100 });
    expect(caseHours.items.every((h: { caseId: number; employee: string }) => h.caseId === 4 && h.employee === "Jonas Berg")).toBe(true);
    const weeks = await run("get_ordrestyring_hours_summary", { groupBy: "week", caseId: 3 });
    expect(weeks.groups[0].week).toMatch(/^\d{4}-W\d{2}$/);
  });

  it("materialer har danske priser og summeres pr. sag", async () => {
    const listed = await run("list_ordrestyring_materials", { search: "trykimprægneret", limit: 100 });
    expect(listed.count).toBeGreaterThan(0);
    const summary = await run("get_ordrestyring_materials_summary", {});
    const all = await run("list_ordrestyring_materials", { limit: 100 });
    expect(summary.total).toBeCloseTo(all.totalValue, 2);
    expect(summary.cases[0].total).toBeGreaterThan(summary.cases.at(-1).total);
  });

  it("fakturaer: a conto og slutfakturaer, forfaldne med kontaktoplysninger", async () => {
    const invoices = await run("list_ordrestyring_invoices", { limit: 100 });
    expect(new Set(invoices.items.map((i: { status: string }) => i.status))).toEqual(new Set(["Udkast", "Sendt", "Betalt", "Forfalden"]));
    expect(new Set(invoices.items.map((i: { type: string }) => i.type))).toEqual(new Set(["Aconto", "Slutfaktura"]));

    const overdue = await run("get_ordrestyring_overdue_invoices");
    expect(overdue.count).toBe(3);
    expect(overdue.items.every((i: { overdueDays: number; contact: { phone: string } }) => i.overdueDays > 0 && i.contact.phone)).toBe(true);
    expect(overdue.items[0].overdueDays).toBeGreaterThanOrEqual(overdue.items.at(-1).overdueDays);
    expect((await run("list_ordrestyring_invoices", { status: "Forfalden" })).total).toBe(3);

    const final = invoices.items.find((i: { type: string }) => i.type === "Slutfaktura");
    const detail = await run("get_ordrestyring_invoice", { invoiceId: final.id });
    expect(detail.lines.some((l: { total: number }) => l.total < 0)).toBe(true);
    // Moms afrundes til hele øre.
    expect(detail.amountInclVat).toBeCloseTo(detail.amountExclVat * 1.25, 1);
  });

  it("medarbejdere, afdelinger og kalender", async () => {
    const users = await run("list_ordrestyring_users");
    expect(users.departments.map((d: { name: string }) => d.name)).toEqual(["Tømrer", "Snedker"]);
    expect(users.items.map((u: { role: string }) => u.role).sort()).toEqual(["Kontor", "Lærling", "Mester", "Svend", "Svend"]);
    expect(await run("get_ordrestyring_user", { userId: 3 })).toMatchObject({ name: "Jonas Berg", department: "Snedker" });

    const calendar = await run("list_ordrestyring_calendar_events");
    const today = danishDate(new Date());
    expect(calendar.fromDate).toBe(today);
    expect(calendar.items.every((e: { start: string }) => e.start.slice(0, 10) >= today)).toBe(true);
    expect(calendar.items.some((e: { title: string }) => e.title.startsWith("Besigtigelse"))).toBe(true);
  });

  it("get_ordrestyring_business_overview samler aktive sager, ufaktureret arbejde og forfaldne fakturaer", async () => {
    const overview = await run("get_ordrestyring_business_overview");
    expect(overview.cases).toEqual({ active: 4, planned: 1, quotes: 1, completed: 3 });
    expect(overview.uninvoicedWork.total).toBeGreaterThan(0);
    expect(overview.overdueInvoices.count).toBe(3);
    expect(overview.activeCases.every((c: { budgetUsedPct: number }) => c.budgetUsedPct > 0)).toBe(true);
  });

  it("kræver at organisationen har slået Ordrestyring til og at brugeren har forbundet", async () => {
    fake.db = new FakeDatabase();
    seed(["outlook"]);
    await expect(run("list_ordrestyring_cases")).rejects.toThrow("ikke aktiveret Ordrestyring");

    fake.db = new FakeDatabase();
    seed();
    await expect(run("list_ordrestyring_cases")).rejects.toThrow("Ingen Ordrestyring-forbindelse");
  });
});

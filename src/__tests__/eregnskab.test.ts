import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";

// e-Regnskab-connectoren: auth-wrapperen (demo mode, ApiKey-headeren, fejl) og tools i demo mode. Databasen er in-memory, og
// fetch er mocket, så intet sendes til publicapi.e-regnskab.dk.

const fake = vi.hoisted(() => ({ db: null as unknown as FakeDatabase }));
vi.mock("../db/supabase.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/supabase.js")>()),
  supabase: () => fake.db.client(),
  constructionDb: () => fake.db.client("construction"),
  syncDb: () => fake.db.client("sync"),
}));

const { createEregnskabClient, createLiveClient, EregnskabApiError, eregnskabHeaders, isDemoMode, saveEregnskabConnection, testEregnskabKey } = await import("../connectors/eregnskab/auth.js");
const { DEMO_COMPANY_NAME, resetDemoData } = await import("../connectors/eregnskab/demo-data.js");
const { eregnskabTools, EREGNSKAB_CONFIRM_TOOLS, eregnskabConfirmDetails } = await import("../connectors/eregnskab/tools.js");
const { getConnectorStatus } = await import("../db/users.js");

const ORG = "00000000-0000-0000-0000-00000000000a";
const USER = "jens@demo-malerservice.dk";
const OTHER = "lars@demo-malerservice.dk";

const tool = (name: string) => eregnskabTools.find((t) => t.name === name)!;
const run = async (name: string, input: unknown = {}, userId = USER) => JSON.parse(await tool(name).run({ userId, accessToken: async () => "" }, input));

function seed(enabled: string[] = ["eregnskab"]) {
  fake.db.seed("organizations", [{ id: ORG, name: "Demo Malerservice", slug: "demo", plan: "professional", active: true, enabled_personal_connectors: enabled }]);
  fake.db.seed("users", [
    { email: USER, role: "org_admin", active: true, org_id: ORG },
    { email: OTHER, role: "user", active: true, org_id: ORG },
  ]);
}

beforeEach(() => {
  fake.db = new FakeDatabase();
  resetDemoData();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("auth-wrapper", () => {
  it("er i demo mode uden en API-nøgle", () => {
    expect(isDemoMode(null)).toBe(true);
    expect(isDemoMode(undefined)).toBe(true);
    expect(isDemoMode("   ")).toBe(true);
    expect(isDemoMode("ek_live_123")).toBe(false);
    expect(createEregnskabClient(null, USER).demo).toBe(true);
    expect(createEregnskabClient("ek_live_123", USER).demo).toBe(false);
  });

  it("sender API-nøglen i ApiKey-headeren mod publicapi.e-regnskab.dk", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify([{ accountNumber: "1" }]), { status: 200, headers: { "content-type": "application/json" } });
    });
    const client = createLiveClient("ek_live_123");
    await client.get("/Customer", { search: "Søndergård", page: undefined });
    await client.post("/Offer/Standard", { accountNumber: "1", title: "Maling" });

    expect(calls[0]!.url).toBe("https://publicapi.e-regnskab.dk/Customer?search=S%C3%B8nderg%C3%A5rd");
    expect(calls[0]!.init.headers).toMatchObject({ ApiKey: "ek_live_123" });
    expect((calls[0]!.init.headers as Record<string, string>)["Content-Type"]).toBeUndefined();
    expect(calls[1]!.init).toMatchObject({ method: "POST", body: JSON.stringify({ accountNumber: "1", title: "Maling" }) });
    expect(calls[1]!.init.headers).toMatchObject({ ApiKey: "ek_live_123", "Content-Type": "application/json" });
    expect(eregnskabHeaders("k", false)).toEqual({ ApiKey: "k", Accept: "application/json, application/pdf" });
  });

  it("oversætter fejlsvar til EregnskabApiError med status og besked", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ title: "Ugyldig nøgle" }), { status: 401 }));
    const err = await createLiveClient("forkert").get("/Customer").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EregnskabApiError);
    expect(err).toMatchObject({ status: 401, message: "Ugyldig nøgle" });
  });

  it("tester demo mode uden at kalde e-Regnskab, og en rigtig nøgle mod CompanyInfo", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ companyName: "Hansen Maler ApS" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await testEregnskabKey(null)).toEqual({ success: true, demo: true, message: "Demo mode aktiv — forbundet med eksempeldata", companyName: DEMO_COMPANY_NAME });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await testEregnskabKey("ek_live_123")).toMatchObject({ success: true, demo: false, companyName: "Hansen Maler ApS" });
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toBe("https://publicapi.e-regnskab.dk/CompanyInfo/Standard");
  });

  it("gemmer en rigtig nøgle krypteret og demo mode uden nøgle, og viser det i forbindelsesstatus", async () => {
    seed();
    vi.stubEnv("SQL_ENCRYPTION_KEY", "test-nøgle");
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ companyName: "Hansen Maler ApS" }), { status: 200 }));
    await saveEregnskabConnection(OTHER, "ek_live_123");
    await saveEregnskabConnection(USER, null);
    const rows = fake.db.rows("eregnskab_connections");
    expect(rows.find((r) => r.user_id === OTHER)!.api_key).not.toContain("ek_live_123");
    expect(rows.find((r) => r.user_id === USER)).toMatchObject({ api_key: null, company_name: DEMO_COMPANY_NAME });

    const status = await getConnectorStatus([USER, OTHER]);
    expect(status.get(USER)!.eregnskab).toEqual({ connected: true, companyName: DEMO_COMPANY_NAME, demo: true });
    expect(status.get(OTHER)!.eregnskab).toEqual({ connected: true, companyName: "Hansen Maler ApS", demo: false });
  });

  it("afviser en nøgle, e-Regnskab ikke godkender, uden at gemme den", async () => {
    vi.stubGlobal("fetch", async () => new Response("", { status: 401 }));
    expect(await saveEregnskabConnection(USER, "forkert")).toMatchObject({ success: false });
    expect(fake.db.rows("eregnskab_connections")).toHaveLength(0);
  });
});

describe("tools i demo mode", () => {
  beforeEach(() => {
    seed();
    fake.db.seed("eregnskab_connections", [
      { user_id: USER, api_key: null, company_name: DEMO_COMPANY_NAME },
      { user_id: OTHER, api_key: null, company_name: DEMO_COMPANY_NAME },
    ]);
    // Demo mode må aldrig kalde nettet.
    vi.stubGlobal("fetch", async () => {
      throw new Error("fetch i demo mode");
    });
  });

  it("list_eregnskab_customers viser danske eksempelkunder og kan søge", async () => {
    const all = await run("list_eregnskab_customers");
    expect(all.demo).toContain("Demo mode");
    expect(all.items.map((c: { name: string }) => c.name)).toEqual(expect.arrayContaining(["Boligforeningen Søndergård", "Henrik & Søn Ejendomme ApS", "Kommune Teknik Roskilde"]));
    expect(all.items.every((c: { accountNumber: string }) => /^\d+$/.test(c.accountNumber))).toBe(true);

    const found = await run("list_eregnskab_customers", { search: "roskilde kommune teknik".split(" ")[2] });
    expect(found.items.map((c: { name: string }) => c.name)).toEqual(["Kommune Teknik Roskilde"]);
  });

  it("list_eregnskab_appointments viser sager med forskellige statusser og kan filtrere", async () => {
    const all = await run("list_eregnskab_appointments");
    expect(new Set(all.items.map((a: { status: string }) => a.status))).toEqual(new Set(["Igangværende", "Planlagt", "Afsluttet"]));
    const running = await run("list_eregnskab_appointments", { status: "Igangværende" });
    expect(running.count).toBeGreaterThan(0);
    expect(running.items.every((a: { status: string; registeredHours: number }) => a.status === "Igangværende" && a.registeredHours > 0)).toBe(true);
  });

  it("create_eregnskab_offer opretter en kladde med linjer prissat fra timepriser og lager", async () => {
    const offer = await run("create_eregnskab_offer", {
      accountNumber: "10002",
      title: "Maling af trappeopgang",
      description: "Vægge og lofter, 2 gange",
      lines: [
        { type: "work", description: "Maling, 2 gange", hours: 10, employee: "Lars Nielsen" },
        { type: "item", itemNumber: "MAL-VAEG10", quantity: 2 },
        { type: "work", description: "Tømrer, nye fodlister", hours: 2, employee: "Peter Hansen" },
      ],
    });
    expect(offer).toMatchObject({ status: "Kladde", customerName: "Henrik & Søn Ejendomme ApS", title: "Maling af trappeopgang" });
    // 10 t × 475 + 2 × 985 + 2 t × 525
    expect(offer.totalExclVat).toBe(7_770);
    expect(offer.totalInclVat).toBe(9_712.5);
    expect(offer.lines.map((l: { lineType: string }) => l.lineType)).toEqual(["Text", "Work", "Item", "Work"]);

    const listed = await run("list_eregnskab_offers", { status: "Kladde" });
    expect(listed.items.map((o: { hnOfferID: number }) => o.hnOfferID)).toContain(offer.hnOfferID);
    // Demo-data er pr. bruger.
    const other = await run("list_eregnskab_offers", { status: "Kladde" }, OTHER);
    expect(other.items.map((o: { hnOfferID: number }) => o.hnOfferID)).not.toContain(offer.hnOfferID);
  });

  it("accept og fakturering: et accepteret tilbud bliver en aftale, der kan faktureres og afsluttes", async () => {
    const offer = await run("create_eregnskab_offer", { accountNumber: "10001", title: "Maling af vaskeri", lines: [{ type: "work", description: "Maling", hours: 8, hourlyRate: 475 }] });
    const accepted = await run("accept_eregnskab_offer", { hnOfferID: offer.hnOfferID });
    expect(accepted.offer.status).toBe("Accepteret");
    expect(accepted.appointment).toMatchObject({ status: "Planlagt", budgetExclVat: 3_800, hnOfferID: offer.hnOfferID });

    const closed = await run("invoice_and_close_eregnskab_appointment", { hnAppointmentID: accepted.appointment.hnAppointmentID });
    expect(closed.appointment.status).toBe("Afsluttet");
    expect(closed.invoice).toMatchObject({ totalExclVat: 3_800, totalInclVat: 4_750, status: "Ikke betalt", customerName: "Boligforeningen Søndergård" });
    await expect(run("accept_eregnskab_offer", { hnOfferID: offer.hnOfferID })).rejects.toThrow("accepteret");
  });

  it("fakturaer har forfaldsdatoer og betalingsstatus, og PDF'en kan hentes", async () => {
    const invoices = await run("list_eregnskab_invoices");
    expect(new Set(invoices.items.map((i: { status: string }) => i.status))).toEqual(new Set(["Betalt", "Ikke betalt", "Forfalden"]));
    const overdue = invoices.items.find((i: { status: string }) => i.status === "Forfalden");
    expect(overdue.overdueDays).toBeGreaterThan(0);

    const pdf = await run("get_eregnskab_invoice_pdf", { hnInvoiceID: overdue.hnInvoiceID });
    expect(pdf).toMatchObject({ contentType: "application/pdf" });
    expect(pdf.url).toMatch(new RegExp(`/api/eregnskab/invoices/${overdue.hnInvoiceID}/pdf$`));
  });

  it("medarbejdere, stamdata og statistik", async () => {
    const users = await run("list_eregnskab_users");
    expect(users.items).toEqual(expect.arrayContaining([expect.objectContaining({ name: "Lars Nielsen", trade: "Maler", hourlyRate: 475 }), expect.objectContaining({ name: "Peter Hansen", trade: "Tømrer", hourlyRate: 525 }), expect.objectContaining({ name: "Mette Sørensen", trade: "VVS", hourlyRate: 550 })]));
    expect(await run("get_eregnskab_company_info")).toMatchObject({ companyName: DEMO_COMPANY_NAME, cvr: expect.stringMatching(/^\d{8}$/) });
    const stats = await run("get_eregnskab_offer_statistics");
    expect(stats.hitRatePct).toBeGreaterThan(0);
    expect((await run("get_eregnskab_balance")).totals.result).toBeGreaterThan(0);
    expect((await run("list_eregnskab_work_hours")).employees).toHaveLength(5);
  });

  it("kræver at organisationen har slået e-Regnskab til og at brugeren har forbundet", async () => {
    fake.db = new FakeDatabase();
    seed(["outlook"]);
    await expect(run("list_eregnskab_customers")).rejects.toThrow("ikke aktiveret e-Regnskab");

    fake.db = new FakeDatabase();
    seed();
    await expect(run("list_eregnskab_customers")).rejects.toThrow("Ingen e-Regnskab-forbindelse");
  });

  it("alle skrivende tools kræver bekræftelse, og kortet viser kundens navn og demo mode", async () => {
    const writing = eregnskabTools.filter((t) => t.annotations.readOnlyHint !== true).map((t) => t.name);
    expect(new Set(writing)).toEqual(new Set(EREGNSKAB_CONFIRM_TOOLS));

    const details = await eregnskabConfirmDetails(USER, "create_eregnskab_offer", { accountNumber: "10001", title: "Maling", lines: [{ type: "work", description: "Maling", hours: 4, hourlyRate: 475 }] });
    expect(details).toMatchObject({ title: "Opret tilbud i e-Regnskab?", demo: true });
    expect((details as { rows: [string, string][] }).rows).toEqual(expect.arrayContaining([["Kunde", "Boligforeningen Søndergård (konto 10001)"], ["Beløb ekskl. moms", "1.900,00 kr."]]));
  });
});

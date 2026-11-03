import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";

// Tilbuds-agentens sprint 4: BBR-opslag (lookup_bbr), lignende afsluttede sager (find_similar_projects), kalkulationsmotoren
// (calculate_estimate, manage_pricing_rules) og berigelsen i create_quote_from_lead. Databasen er in-memory, og fetch er mocket,
// så der går ingen kald til Dataforsyningen eller Datafordeleren.

const fake = vi.hoisted(() => ({ db: null as unknown as FakeDatabase }));
vi.mock("../db/supabase.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/supabase.js")>()),
  supabase: () => fake.db.client(),
  constructionDb: () => fake.db.client("construction"),
  syncDb: () => fake.db.client("sync"),
}));

const { lookupBbr, utm32ToLatLng, mainBuilding } = await import("../connectors/bbr/api.js");
const { calculateEstimate, findSimilarProjects, NO_ESTIMATE_DATA, projectTypesMatch } = await import("../db/project-estimates.js");
const { listPricingRules, setPricingRule } = await import("../db/pricing-rules.js");
const { managePricingRules, managePricingRulesSchema } = await import("../connectors/construction/tools.js");
const { createQuoteFromLead } = await import("../connectors/inbox/quote-from-lead.js");

const ORG_A = "00000000-0000-0000-0000-00000000000a";
const ORG_B = "00000000-0000-0000-0000-00000000000b";
const HUSNUMMER_ID = "0a3f507a-b2e6-32b8-e044-0003ba298018";

// --- fetch-mock: gsearch (datavask) og BBR ---

const GSEARCH_HIT = {
  id: HUSNUMMER_ID,
  visningstekst: "Vesterbrogade 42, 1620 København V",
  geometri: { type: "MultiPoint", coordinates: [[722_400, 6_175_300]] },
};
const BBR_BUILDINGS = [
  // Garage: større end intet, men ikke hovedbygningen.
  { id: "b-garage", status: "6", byg021BygningensAnvendelse: "910", byg038SamletBygningsareal: 30, byg041BebyggetAreal: 30 },
  {
    id: "b-main",
    status: "6",
    byg021BygningensAnvendelse: "140",
    byg026Opførelsesår: 1903,
    byg032YdervæggensMateriale: "1",
    byg033Tagdækningsmateriale: "5",
    byg038SamletBygningsareal: 1450,
    byg039BygningensSamledeBoligAreal: 1200,
    byg041BebyggetAreal: 360,
    byg054AntalEtager: 4,
    byg056Varmeinstallation: "1",
  },
  // Revet ned (historisk): tæller ikke, selv om den er størst.
  { id: "b-old", status: "10", byg021BygningensAnvendelse: "140", byg038SamletBygningsareal: 5000 },
];

type Call = { url: URL; headers: Record<string, string> };
let calls: Call[] = [];

function mockFetch(responses: { gsearch?: unknown; bbr?: unknown; fail?: "gsearch" | "bbr"; status?: number }) {
  calls = [];
  vi.stubGlobal("fetch", async (input: URL | string, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
    const isGsearch = url.host === "api.dataforsyningen.dk";
    if (responses.fail === (isGsearch ? "gsearch" : "bbr")) throw new TypeError("fetch failed");
    if (responses.status && !isGsearch) return new Response("fejl", { status: responses.status });
    return new Response(JSON.stringify(isGsearch ? (responses.gsearch ?? [GSEARCH_HIT]) : (responses.bbr ?? BBR_BUILDINGS)), { status: 200 });
  });
}

// --- Testdata: afsluttede sager med tilbud ---

function seedCompleted(orgId: string, rows: { type: string; m2: number | null; total: number; customer?: string; status?: string; completedAt?: string }[]) {
  return rows.map((r) => {
    const [customer] = fake.db.seed("construction.customers", [{ org_id: orgId, name: r.customer ?? "Kunde" }]);
    const [project] = fake.db.seed("construction.projects", [
      {
        org_id: orgId,
        customer_id: customer!.id,
        title: `${r.type}, ${r.customer ?? "Kunde"}`,
        type: r.type,
        square_meters: r.m2,
        status: r.status ?? "afsluttet",
        completed_at: r.completedAt ?? "2026-06-01T00:00:00Z",
      },
    ]);
    const [quote] = fake.db.seed("construction.quotes", [{ org_id: orgId, project_id: project!.id, version: 1, status: "accepteret", total_amount: r.total }]);
    fake.db.seed("construction.quote_items", [
      { quote_id: quote!.id, description: "Materialer", estimated_hours: 0, hourly_rate: 0, estimated_materials: r.total * 0.4, actual_hours: null, actual_materials: null },
      { quote_id: quote!.id, description: "Arbejdsløn", estimated_hours: r.total / 1000, hourly_rate: 600, estimated_materials: 0, actual_hours: r.total / 900, actual_materials: null },
    ]);
    return project!.id as string;
  });
}

const TAG_PROJECTS = [
  { type: "tagudskiftning", m2: 120, total: 228_000, customer: "Hansen", completedAt: "2026-03-01T00:00:00Z" },
  { type: "tagreparation", m2: 45, total: 67_500, customer: "Fjord", completedAt: "2026-05-01T00:00:00Z" },
  { type: "nyt tag", m2: 200, total: 420_000, customer: "Nielsen", completedAt: "2026-04-01T00:00:00Z" },
];

beforeEach(() => {
  fake.db = new FakeDatabase();
  fake.db.seed("organizations", [
    { id: ORG_A, name: "Firma A", theme: {} },
    { id: ORG_B, name: "Firma B", theme: {} },
  ]);
  vi.stubEnv("DATAFORSYNINGEN_TOKEN", "token-123");
  vi.stubEnv("DATAFORDELER_USERNAME", "bruger");
  vi.stubEnv("DATAFORDELER_PASSWORD", "hemmelig");
  vi.stubEnv("BBR_API_URL", "");
  mockFetch({});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("lookup_bbr", () => {
  it("vasker adressen og henter hovedbygningens data med kodeoversættelser", async () => {
    const result = await lookupBbr("Vesterbrogade 42, 1620 København V");
    expect(result).toEqual({
      found: true,
      formatted_address: "Vesterbrogade 42, 1620 København V",
      coordinates: { lat: expect.any(Number), lng: expect.any(Number) },
      building: {
        year_built: 1903,
        roof_material: "Tegl",
        wall_material: "Mursten",
        building_area_m2: 360,
        total_area_m2: 1200,
        floors: 4,
        usage: "Etageboligbygning",
        heating: "Fjernvarme/blokvarme",
        energy_label: null,
      },
    });
    // UTM 32N omregnet til København V.
    expect(result.coordinates!.lat).toBeCloseTo(55.67, 1);
    expect(result.coordinates!.lng).toBeCloseTo(12.55, 1);

    expect(calls).toHaveLength(2);
    expect(calls[0]!.url.searchParams.get("q")).toBe("Vesterbrogade 42, 1620 København V");
    expect(calls[0]!.url.searchParams.get("token")).toBe("token-123");
    expect(calls[1]!.url.host).toBe("services.datafordeler.dk");
    expect(calls[1]!.url.searchParams.get("husnummer")).toBe(HUSNUMMER_ID);
    expect(calls[1]!.headers.Authorization).toBe(`Basic ${Buffer.from("bruger:hemmelig").toString("base64")}`);
  });

  it("oversætter brændsel og ukendte koder", async () => {
    mockFetch({ bbr: [{ byg021BygningensAnvendelse: "120", byg033Tagdækningsmateriale: "3", byg056Varmeinstallation: "2", byg057Opvarmningsmiddel: "7", byg032YdervæggensMateriale: "77" }] });
    const { building } = await lookupBbr("Testvej 1, 8000 Aarhus C");
    expect(building).toMatchObject({ roof_material: "Fibercement, herunder asbest (eternit)", heating: "Centralvarme med én fyringsenhed (naturgas)", wall_material: "kode 77", usage: "Fritliggende enfamiliehus" });
  });

  it("ukendt adresse giver found: false", async () => {
    mockFetch({ gsearch: [] });
    const result = await lookupBbr("Findesikkevej 999, 9999 Ingensteds");
    expect(result).toMatchObject({ found: false, building: null, message: "Adressen blev ikke fundet i adresseregistret." });
    expect(calls).toHaveLength(1);
  });

  it("adresse uden BBR-bygninger giver found: false med koordinater", async () => {
    mockFetch({ bbr: [] });
    const result = await lookupBbr("Vesterbrogade 42, 1620 København V");
    expect(result).toMatchObject({ found: false, coordinates: { lat: expect.any(Number) }, message: expect.stringContaining("ingen bygningsdata") });
  });

  it("kaster ikke, når API'et er nede eller svarer med fejl", async () => {
    mockFetch({ fail: "gsearch" });
    expect(await lookupBbr("Vesterbrogade 42, 1620 København V")).toMatchObject({ found: false, message: expect.stringContaining("kunne ikke gennemføres") });
    mockFetch({ status: 503 });
    expect(await lookupBbr("Vesterbrogade 42, 1620 København V")).toMatchObject({ found: false, message: expect.stringContaining("503") });
  });

  it("uden husnummer eller uden nøgler kaldes API'et slet ikke", async () => {
    expect(await lookupBbr("Valby")).toMatchObject({ found: false, message: expect.stringContaining("husnummer") });
    vi.stubEnv("DATAFORDELER_PASSWORD", "");
    expect(await lookupBbr("Vesterbrogade 42")).toMatchObject({ found: false, message: expect.stringContaining("ikke sat op") });
    expect(calls).toHaveLength(0);
  });

  it("omregner UTM 32N og vælger hovedbygningen", () => {
    const { lat, lng } = utm32ToLatLng(500_000, 6_200_000);
    expect(lng).toBeCloseTo(9, 6);
    expect(lat).toBeCloseTo(55.94, 1);
    expect(mainBuilding(BBR_BUILDINGS)?.id).toBe("b-main");
  });
});

describe("find_similar_projects", () => {
  it("matcher projekttyper løst", () => {
    expect(projectTypesMatch("tagudskiftning", "tag")).toBe(true);
    expect(projectTypesMatch("tagudskiftning", "tagarbejde")).toBe(true);
    expect(projectTypesMatch("tagudskiftning", "nyt tag")).toBe(true);
    expect(projectTypesMatch("Malerarbejde", "maling af lejlighed")).toBe(true);
    expect(projectTypesMatch("badeværelse", "renovering af bad")).toBe(true);
    expect(projectTypesMatch("tagudskiftning", "badeværelse")).toBe(false);
    expect(projectTypesMatch("renovering af køkken", "renovering af bad")).toBe(false);
  });

  it("finder afsluttede sager af lignende type med pris pr. m² og statistik", async () => {
    seedCompleted(ORG_A, [...TAG_PROJECTS, { type: "badeværelse", m2: 8, total: 150_000 }, { type: "tag", m2: 100, total: 1, status: "i_gang" }]);
    const result = await findSimilarProjects(ORG_A, { projectType: "tag" });

    // Nyeste først uden areal.
    expect(result.matches.map((m) => m.customer_name)).toEqual(["Fjord", "Nielsen", "Hansen"]);
    expect(result.matches[0]).toMatchObject({ project_type: "tagreparation", area_m2: 45, quote_total: 67_500, price_per_m2: 1_500, completed_at: "2026-05-01T00:00:00Z" });
    expect(result.matches[0]!.items_summary).toEqual(["Materialer: 27.000,00 kr.", "Arbejdsløn: 40.500,00 kr."]);
    expect(result.matches[0]!.actual_hours).toBe(75);
    expect(result.statistics).toEqual({ avg_price_per_m2: 1_833.33, min_price_per_m2: 1_500, max_price_per_m2: 2_100, sample_size: 3 });
  });

  it("sorterer efter areal tættest på og begrænser antallet", async () => {
    seedCompleted(ORG_A, TAG_PROJECTS);
    const result = await findSimilarProjects(ORG_A, { projectType: "tagarbejde", areaM2: 130, maxResults: 2 });
    expect(result.matches.map((m) => m.area_m2)).toEqual([120, 200]);
    expect(result.total_matches).toBe(3);
    expect(result.statistics).toMatchObject({ sample_size: 2, avg_price_per_m2: 2_000 });
  });

  it("uden match: tom liste, ingen statistik og kendte typer i noten", async () => {
    seedCompleted(ORG_A, TAG_PROJECTS);
    const result = await findSimilarProjects(ORG_A, { projectType: "køkken" });
    expect(result.matches).toEqual([]);
    expect(result.statistics).toEqual({ avg_price_per_m2: null, min_price_per_m2: null, max_price_per_m2: null, sample_size: 0 });
    expect(result.note).toContain("tagudskiftning");
  });
});

describe("calculate_estimate", () => {
  it("med prisregel og historik: regel × areal, opdelt i poster, høj tillid", async () => {
    await setPricingRule(ORG_A, { projectType: "Badeværelse", defaultPricePerUnit: 20_000 });
    seedCompleted(ORG_A, [
      { type: "badeværelse", m2: 6, total: 108_000 },
      { type: "badeværelse", m2: 10, total: 190_000 },
    ]);
    const estimate = await calculateEstimate(ORG_A, { projectType: "badeværelse", areaM2: 8 });
    expect(estimate).toMatchObject({
      total: 160_000,
      price_per_m2: 20_000,
      breakdown: [
        { description: "Materialer (40 %)", amount: 64_000 },
        { description: "Arbejdsløn (50 %)", amount: 80_000 },
        { description: "Dækningsbidrag (10 %)", amount: 16_000 },
      ],
      based_on: { pricing_rule: true, pricing_rule_type: "badeværelse", historical_projects: 2, avg_historical_price_per_m2: 18_500 },
      confidence: "high",
      modifiers_applied: [],
    });
  });

  it("uden prisregel bruges historikkens gennemsnit, medium tillid", async () => {
    seedCompleted(ORG_A, TAG_PROJECTS);
    const estimate = await calculateEstimate(ORG_A, { projectType: "tagudskiftning", areaM2: 100 });
    expect(estimate.based_on).toMatchObject({ pricing_rule: false, historical_projects: 3, avg_historical_price_per_m2: 1_833.33 });
    expect(estimate.total).toBe(183_333);
    expect(estimate.confidence).toBe("medium");
    expect(estimate.breakdown.reduce((sum, l) => sum + l.amount, 0)).toBe(183_333);
  });

  it("prisregel matches løst på type", async () => {
    await setPricingRule(ORG_A, { projectType: "tag", defaultPricePerUnit: 2_000 });
    const estimate = await calculateEstimate(ORG_A, { projectType: "tagudskiftning", areaM2: 50 });
    expect(estimate).toMatchObject({ total: 100_000, confidence: "medium", based_on: { pricing_rule: true, pricing_rule_type: "tag", historical_projects: 0 } });
  });

  it("uden regel og historik: intet estimat, lav tillid", async () => {
    const estimate = await calculateEstimate(ORG_A, { projectType: "fliser", areaM2: 20 });
    expect(estimate).toMatchObject({ total: null, price_per_m2: null, breakdown: [], confidence: "low", message: NO_ESTIMATE_DATA });
  });

  it("modifiers: asbest +15 % og stillads +10 % som separate poster; ukendte ignoreres", async () => {
    await setPricingRule(ORG_A, { projectType: "malerarbejde", defaultPricePerUnit: 350 });
    const estimate = await calculateEstimate(ORG_A, { projectType: "malerarbejde", areaM2: 100, modifiers: ["Asbest", "stillads", "weekend"] });
    expect(estimate.breakdown.slice(3)).toEqual([
      { description: "Tillæg for asbest (sanering og bortskaffelse) +15 %", amount: 5_250 },
      { description: "Tillæg for stillads +10 %", amount: 3_500 },
    ]);
    expect(estimate).toMatchObject({ total: 43_750, price_per_m2: 437.5, modifiers_applied: ["asbest", "stillads"], modifiers_ignored: ["weekend"] });

    const driving = await calculateEstimate(ORG_A, { projectType: "malerarbejde", areaM2: 100, modifiers: ["Lang kørsel"] });
    expect(driving).toMatchObject({ total: 36_750, modifiers_applied: ["lang_kørsel"] });
  });
});

describe("manage_pricing_rules", () => {
  it("list uden regler, set opretter og opdaterer, list viser reglen", async () => {
    expect(await managePricingRules(ORG_A, { action: "list" })).toContain("ingen prisregler");

    const created = JSON.parse(await managePricingRules(ORG_A, { action: "set", project_type: "Malerarbejde", default_price_per_unit: 350 }));
    expect(created).toMatchObject({
      created: true,
      rule: { projectType: "malerarbejde", defaultPricePerUnit: 350, split: { materials: "40 %", labor: "50 %", margin: "10 %" } },
    });

    const updated = JSON.parse(await managePricingRules(ORG_A, { action: "set", project_type: "malerarbejde", material_pct: 0.3, labor_pct: 0.55, margin_pct: 0.15 }));
    expect(updated).toMatchObject({ updated: true, rule: { defaultPricePerUnit: 350, split: { materials: "30 %", labor: "55 %", margin: "15 %" } } });
    expect(fake.db.rows("construction.pricing_rules")).toHaveLength(1);

    const listed = JSON.parse(await managePricingRules(ORG_A, { action: "list" }));
    expect(listed.rules).toEqual([expect.objectContaining({ projectType: "malerarbejde", defaultPricePerUnit: 350 })]);
  });

  it("afviser andele, der ikke summer til 100 %, og set uden project_type", async () => {
    expect(await managePricingRules(ORG_A, { action: "set", project_type: "tag", default_price_per_unit: 2_000, margin_pct: 0.2 })).toContain("skal tilsammen give 100 %");
    expect(await managePricingRules(ORG_A, { action: "set", project_type: "tag", min_price_per_unit: 3_000, max_price_per_unit: 2_000 })).toContain("Minimumsprisen");
    expect(fake.db.rows("construction.pricing_rules")).toHaveLength(0);
    expect(managePricingRulesSchema.safeParse({ action: "set", default_price_per_unit: 100 }).success).toBe(false);
  });
});

describe("create_quote_from_lead med berigelse", () => {
  function seedLead(orgId: string, parsed: Record<string, unknown>) {
    const [item] = fake.db.seed("inbox_items", [
      {
        org_id: orgId,
        outlook_message_id: `m-${Math.random()}`,
        classification: "lead",
        from_email: "lars@example.dk",
        from_name: "Lars Jensen",
        subject: "Nyt badeværelse",
        parsed_data: { customer_name: "Lars Jensen", contact_email: "lars@example.dk", special_requirements: [], ...parsed },
        received_at: "2026-11-02T08:00:00Z",
        processed: false,
      },
    ]);
    return item!.id as string;
  }
  const BATHROOM_LEAD = { address: "Vesterbrogade 42, 1620 København V", project_type: "Badeværelse", area_m2: 8, description: "Nyt badeværelse" };

  it("inkluderer BBR-data og estimat og gemmer BBR-data på sagen", async () => {
    await setPricingRule(ORG_A, { projectType: "badeværelse", defaultPricePerUnit: 20_000 });
    seedCompleted(ORG_A, [{ type: "badeværelse", m2: 10, total: 185_000 }]);
    const result = await createQuoteFromLead(ORG_A, { inbox_item_id: seedLead(ORG_A, BATHROOM_LEAD) });

    expect(result.bbr).toMatchObject({ found: true, building: { year_built: 1903, wall_material: "Mursten", heating: "Fjernvarme/blokvarme", floors: 4 } });
    expect(result.estimate).toMatchObject({ total: 160_000, price_per_m2: 20_000, confidence: "high", based_on: { historical_projects: 1 } });
    expect(result.amountExclVat).toBeNull();
    expect(result.nextSteps[0]).toContain("estimate.total");

    const project = fake.db.rows("construction.projects").find((p) => p.id === result.projectId)!;
    expect(project.bbr_data).toMatchObject({ year_built: 1903, roof_material: "Tegl", formatted_address: "Vesterbrogade 42, 1620 København V", fetched_at: expect.any(String) });
  });

  it("opretter stadig sag og tilbud, når BBR er nede og der ingen data er", async () => {
    mockFetch({ fail: "bbr" });
    const result = await createQuoteFromLead(ORG_A, { inbox_item_id: seedLead(ORG_A, BATHROOM_LEAD) });
    expect(result.created).toBe(true);
    expect(result.bbr).toMatchObject({ found: false });
    expect(result.estimate).toMatchObject({ total: null, confidence: "low" });
    expect(fake.db.rows("construction.projects")[0]!.bbr_data).toBeUndefined();
    expect(fake.db.rows("construction.quotes")).toHaveLength(1);
  });

  it("uden adresse og areal springes berigelsen over", async () => {
    const result = await createQuoteFromLead(ORG_A, { inbox_item_id: seedLead(ORG_A, { project_type: "maling" }) });
    expect(result).toMatchObject({ created: true, bbr: null, estimate: null });
    expect(calls).toHaveLength(0);
  });
});

describe("org-isolation", () => {
  it("prisregler: hver organisation har sine egne, og B's regel bruges ikke af A", async () => {
    await setPricingRule(ORG_B, { projectType: "malerarbejde", defaultPricePerUnit: 999 });
    expect(await listPricingRules(ORG_A)).toEqual([]);
    expect(await calculateEstimate(ORG_A, { projectType: "malerarbejde", areaM2: 10 })).toMatchObject({ total: null, confidence: "low" });

    await setPricingRule(ORG_A, { projectType: "malerarbejde", defaultPricePerUnit: 350 });
    expect(fake.db.rows("construction.pricing_rules")).toHaveLength(2);
    expect((await listPricingRules(ORG_B))[0]).toMatchObject({ orgId: ORG_B, defaultPricePerUnit: 999 });
    expect(await calculateEstimate(ORG_A, { projectType: "malerarbejde", areaM2: 10 })).toMatchObject({ total: 3_500 });
  });

  it("find_similar_projects ser kun organisationens egne sager", async () => {
    seedCompleted(ORG_B, TAG_PROJECTS);
    seedCompleted(ORG_A, [{ type: "tag", m2: 100, total: 180_000, customer: "Egen kunde" }]);
    const result = await findSimilarProjects(ORG_A, { projectType: "tag" });
    expect(result.matches.map((m) => m.customer_name)).toEqual(["Egen kunde"]);
    expect(result.statistics.sample_size).toBe(1);
  });
});

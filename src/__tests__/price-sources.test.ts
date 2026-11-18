import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";

// Prisgrundlag pr. tilbudslinje (db/price-sources.ts): referencer slås op i organisationens egne data, grundlaget gemmes og
// hentes med linjen, create_quote og update_quote_item sætter det, og det følger posterne fra tilbudssiden over på linjerne.
// Databasen er in-memory; org-opslaget er det rigtige.

const fake = vi.hoisted(() => ({ db: null as unknown as FakeDatabase }));
vi.mock("../db/supabase.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/supabase.js")>()),
  supabase: () => fake.db.client(),
  constructionDb: () => fake.db.client("construction"),
  syncDb: () => fake.db.client("sync"),
}));

const { aiEstimatePriceSource, PriceSourceError, priceSourceFromEstimate, resolvePriceSource } = await import("../db/price-sources.js");
const { createQuoteItems, getQuoteItems } = await import("../db/quote-items.js");
const { createQuote } = await import("../db/quotes.js");
const { constructionTools } = await import("../connectors/construction/tools.js");
const { getQuotePage, pricedQuoteItems, priceTotals } = await import("../connectors/quotes/quote-page.js");

const ORG = "00000000-0000-0000-0000-00000000000a";
const OTHER_ORG = "00000000-0000-0000-0000-00000000000b";
const USER = "mester@firma-a.dk";

let ruleId: string;
let projectId: string;
let otherProjectId: string;

beforeEach(() => {
  fake.db = new FakeDatabase();
  fake.db.seed("organizations", [{ id: ORG, name: "Firma A", theme: {} }]);
  fake.db.seed("users", [{ email: USER, role: "user", active: true, org_id: ORG }]);
  [{ id: ruleId }] = fake.db.seed("construction.pricing_rules", [
    { org_id: ORG, project_type: "malerarbejde", unit: "m2", default_price_per_unit: 180, material_pct: 0.4, labor_pct: 0.5, margin_pct: 0.1 },
  ]) as { id: string }[];
  [{ id: projectId }] = fake.db.seed("construction.projects", [{ org_id: ORG, title: "Vestergade 12", status: "afsluttet", type: "malerarbejde" }]) as { id: string }[];
  [{ id: otherProjectId }] = fake.db.seed("construction.projects", [{ org_id: OTHER_ORG, title: "Andet firmas sag", status: "afsluttet" }]) as { id: string }[];
});

const tool = (name: string) => constructionTools.find((t) => t.name === name)!;
const run = (name: string, input: unknown) => tool(name).run({ userId: USER, accessToken: async () => "token" } as never, input);

describe("resolvePriceSource", () => {
  it("slår en prisregel op på projekttypen og gemmer id og navn", async () => {
    const source = await resolvePriceSource(ORG, { type: "pricelist", reference: "Malerarbejde", reasoning: "180 kr/m² × 85 m²", confidence: "high" });
    expect(source).toEqual({ type: "pricelist", reference: { kind: "pricing_rule", id: ruleId, label: "Prisregel: malerarbejde" }, reasoning: "180 kr/m² × 85 m²", confidence: "high" });
  });

  it("afviser en prisliste, der ikke findes, og nævner organisationens prisregler", async () => {
    const result = resolvePriceSource(ORG, { type: "pricelist", reference: "tag", reasoning: "x", confidence: "high" });
    await expect(result).rejects.toBeInstanceOf(PriceSourceError);
    await expect(result).rejects.toThrow(/malerarbejde/);
    await expect(resolvePriceSource(ORG, { type: "pricelist", reasoning: "x", confidence: "high" })).rejects.toBeInstanceOf(PriceSourceError);
  });

  it("henviser kun til sager i organisationen", async () => {
    const own = await resolvePriceSource(ORG, { type: "historical", reference: projectId, reasoning: "Som Vestergade 12", confidence: "medium" });
    expect(own.reference).toEqual({ kind: "project", id: projectId, label: "Vestergade 12" });
    await expect(resolvePriceSource(ORG, { type: "historical", reference: otherProjectId, reasoning: "x", confidence: "medium" })).rejects.toBeInstanceOf(PriceSourceError);
    // Et gennemsnit af flere sager har ingen enkelt reference.
    expect((await resolvePriceSource(ORG, { type: "historical", reasoning: "Snit af 4 sager", confidence: "high" })).reference).toBeNull();
  });

  it("ignorerer reference ved AI-estimat, og en manuel pris har ingen sikkerhed", async () => {
    expect(await resolvePriceSource(ORG, { type: "ai_estimate", reference: "noget", reasoning: "Typisk 150-200 kr/m²", confidence: "low" })).toMatchObject({ reference: null, confidence: "low" });
    expect(await resolvePriceSource(ORG, { type: "manual", reasoning: "Brugeren sagde 85.000 kr", confidence: "high" })).toMatchObject({ type: "manual", confidence: null });
  });
});

describe("prisgrundlag fra estimater", () => {
  const estimate = (pricingRule: boolean) => ({
    total: 15_300,
    price_per_m2: 180,
    breakdown: [],
    based_on: { pricing_rule: pricingRule, pricing_rule_type: pricingRule ? "malerarbejde" : null, pricing_rule_id: pricingRule ? "rule-1" : null, historical_projects: 3, avg_historical_price_per_m2: 175 },
    confidence: pricingRule ? ("high" as const) : ("medium" as const),
    modifiers_applied: [],
    modifiers_ignored: [],
    notes: [],
  });

  it("en prisregel bliver en prisliste med reference og tallene i begrundelsen", () => {
    const source = priceSourceFromEstimate(estimate(true), 85)!;
    expect(source).toMatchObject({ type: "pricelist", reference: { kind: "pricing_rule", id: "rule-1" }, confidence: "high" });
    expect(source.reasoning).toMatch(/Prisregel malerarbejde: 180,00 kr\.\/m² × 85 m²/);
    expect(source.reasoning).toMatch(/3 tidligere sager/);
  });

  it("uden prisregel bygger prisen på historikken, og en fordelt linje nævner sin andel", () => {
    const source = priceSourceFromEstimate(estimate(false), 85, 0.4)!;
    expect(source).toMatchObject({ type: "historical", reference: null, confidence: "medium" });
    expect(source.reasoning).toMatch(/Gennemsnit af 3 afsluttede sager/);
    expect(source.reasoning).toMatch(/40 % af det samlede estimat/);
  });

  it("uden estimat er der intet grundlag; Claudes skøn er altid lav sikkerhed", () => {
    expect(priceSourceFromEstimate(null, 85)).toBeNull();
    expect(aiEstimatePriceSource("Typisk 150-200 kr/m²")).toMatchObject({ type: "ai_estimate", confidence: "low", reasoning: "Typisk 150-200 kr/m²" });
  });
});

describe("tilbudslinjer", () => {
  it("gemmer og henter prisgrundlaget med linjen", async () => {
    const quote = await createQuote(ORG, { projectId });
    const source = { type: "pricelist" as const, reference: { kind: "pricing_rule" as const, id: ruleId, label: "Prisregel: malerarbejde" }, reasoning: "180 kr/m² × 85 m²", confidence: "high" as const };
    await createQuoteItems(ORG, quote.id, [{ description: "Maling", fixedPrice: 15_300, priceSource: source }, { description: "Uden grundlag", fixedPrice: 100 }]);
    const items = await getQuoteItems(ORG, quote.id);
    expect(items[0]!.priceSource).toEqual(source);
    expect(items[1]!.priceSource).toBeNull();
  });

  it("create_quote gemmer grundlaget pr. linje og opretter intet tilbud ved en ugyldig reference", async () => {
    const line = (reference: string) => ({
      description: "Maling af vægge",
      estimatedHours: 20,
      hourlyRate: 450,
      priceSource: { type: "pricelist", reference, reasoning: "Prisregel malerarbejde", confidence: "high" },
    });
    const rejected = await run("create_quote", { projectId, items: [line("findes-ikke")] });
    expect(rejected).toMatch(/^Tilbuddet blev ikke oprettet: Prislisten 'findes-ikke' findes ikke/);
    expect(fake.db.rows("construction.quotes")).toHaveLength(0);

    const created = JSON.parse(await run("create_quote", { projectId, items: [line("malerarbejde")] }));
    expect(created.quote.items[0].priceSource).toMatchObject({ type: "pricelist", reference: { kind: "pricing_rule", id: ruleId } });
  });

  it("create_quote kræver et prisgrundlag på hver linje", async () => {
    await expect(run("create_quote", { projectId, items: [{ description: "Maling", estimatedHours: 1, hourlyRate: 450 }] })).rejects.toThrow();
  });

  it("update_quote_item: en ny pris uden grundlag er manuel; en tekstrettelse bevarer grundlaget", async () => {
    const created = JSON.parse(
      await run("create_quote", {
        projectId,
        items: [{ description: "Maling", estimatedHours: 20, hourlyRate: 450, priceSource: { type: "ai_estimate", reasoning: "Skøn", confidence: "low" } }],
      }),
    );
    const itemId = created.quote.items[0].id;
    const renamed = JSON.parse(await run("update_quote_item", { quoteItemId: itemId, description: "Maling af stue" }));
    expect(renamed.item.priceSource).toMatchObject({ type: "ai_estimate" });
    const repriced = JSON.parse(await run("update_quote_item", { quoteItemId: itemId, fixedPrice: 12_000 }));
    expect(repriced.item.priceSource).toMatchObject({ type: "manual", confidence: null });
  });
});

describe("tilbudssiden", () => {
  it("viser hver posts prisgrundlag fra tilbudslinjen", async () => {
    const quote = await createQuote(ORG, { projectId });
    const source = { type: "ai_estimate" as const, reference: null, reasoning: "Typisk 150-200 kr/m²", confidence: "low" as const };
    await createQuoteItems(ORG, quote.id, [{ description: "Maling", fixedPrice: 15_000, priceSource: source }]);
    const page = await getQuotePage(ORG, quote.id);
    expect(page!.pricing.lines![0]).toMatchObject({ source, basis: "AI-estimat" });
  });
});

describe("poster fra tilbudssiden", () => {
  const source = { type: "historical" as const, reference: null, reasoning: "Snit af 3 sager", confidence: "medium" as const };
  const lines = [
    { id: "a", category: "Maler", description: "Maling", quantity: 1, unit: "sum", unitPrice: 10_000, basis: null, source },
    { id: "b", category: "Øvrigt", description: "Uden grundlag", quantity: 1, unit: "sum", unitPrice: 2_000, basis: null },
  ];

  it("grundlaget følger posten over på tilbudslinjen", () => {
    const items = pricedQuoteItems(lines, priceTotals(lines));
    expect(items[0]!.priceSource).toEqual(source);
    expect(items[1]!.priceSource).toBeNull();
  });

  it("risikotillæg og avance nævnes i begrundelsen, når de er lagt på prisen", () => {
    const items = pricedQuoteItems(lines, priceTotals(lines, 5, 10));
    expect(items[0]!.priceSource!.reasoning).toBe("Snit af 3 sager Risikotillæg (5 %) og avance (10 %) er fordelt på posterne.");
  });
});

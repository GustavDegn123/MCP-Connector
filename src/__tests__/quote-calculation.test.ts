import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";

// Tilbudsberegninger: linjetotaler og tilbuddets total_amount, moms, afvigelse mod faktiske tal og statistik pr. projekttype.
// Rene funktioner testes direkte; genberegningen af total_amount kører mod en in-memory database.

const fake = vi.hoisted(() => ({ db: null as unknown as FakeDatabase }));
vi.mock("../db/supabase.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/supabase.js")>()),
  supabase: () => fake.db.client(),
  constructionDb: () => fake.db.client("construction"),
  syncDb: () => fake.db.client("sync"),
}));

const { actualLineTotal, createQuoteItems, deleteQuoteItem, estimatedLineTotal, LAST_QUOTE_ITEM_ERROR, updateQuoteItem } = await import("../db/quote-items.js");
const { createQuote, getQuote, quotedPrice, quoteTotals } = await import("../db/quotes.js");
const { getProjectTypeStats, quoteActuals } = await import("../db/project-stats.js");
const { withVat } = await import("../lib/quote-pdf.js");
const { deviation } = await import("../connectors/construction/tools.js");

const ORG = "00000000-0000-0000-0000-00000000000a";

type ItemRow = { description: string; estimated_hours: number; hourly_rate: number; estimated_materials: number; actual_hours?: number; actual_materials?: number };
const item = (estimatedHours: number, hourlyRate: number, estimatedMaterials: number, actual?: { hours?: number; materials?: number }) => ({
  id: "x",
  quoteId: "q",
  description: "Linje",
  trade: null,
  estimatedHours,
  hourlyRate,
  estimatedMaterials,
  fixedPrice: null,
  actualHours: actual?.hours ?? null,
  actualMaterials: actual?.materials ?? null,
  createdAt: "2026-01-01T00:00:00Z",
  priceSource: null,
});

beforeEach(() => {
  fake.db = new FakeDatabase();
});

describe("linjetotaler", () => {
  it("estimeret linjetotal er timer × timepris + materialer", () => {
    expect(estimatedLineTotal(item(24, 450, 1_500))).toBe(12_300);
  });

  it("faktisk linjetotal bruger tilbuddets timepris og er null uden faktiske tal", () => {
    expect(actualLineTotal(item(24, 450, 1_500))).toBeNull();
    expect(actualLineTotal(item(24, 450, 1_500, { hours: 27 }))).toBe(12_150);
    expect(actualLineTotal(item(24, 450, 1_500, { hours: 27, materials: 1_800 }))).toBe(13_950);
  });

  it("quoteTotals summerer timer, arbejdsløn og materialer", () => {
    expect(quoteTotals([item(10, 500, 2_000), item(6, 400, 0)])).toEqual({
      estimatedHours: 16,
      estimatedLabor: 7_400,
      estimatedMaterials: 2_000,
      estimatedTotal: 9_400,
    });
  });
});

describe("tilbuddets total_amount", () => {
  async function newQuote(rows: ItemRow[]) {
    const [project] = fake.db.seed("construction.projects", [{ org_id: ORG, title: "Sag", status: "ny" }]);
    const quote = await createQuote(ORG, { projectId: project!.id as string });
    const items = await createQuoteItems(
      ORG,
      quote.id,
      rows.map((r) => ({ description: r.description, estimatedHours: r.estimated_hours, hourlyRate: r.hourly_rate, estimatedMaterials: r.estimated_materials })),
    );
    return { quoteId: quote.id, items };
  }
  const total = async (quoteId: string) => (await getQuote(ORG, quoteId))!.totalAmount;

  it("sættes til linjernes sum, når linjerne oprettes", async () => {
    const { quoteId } = await newQuote([
      { description: "Maling", estimated_hours: 40, hourly_rate: 450, estimated_materials: 3_500 },
      { description: "Gulv", estimated_hours: 18, hourly_rate: 550, estimated_materials: 2_100 },
    ]);
    expect(await total(quoteId)).toBe(18_000 + 3_500 + 9_900 + 2_100);
  });

  it("genberegnes, når timer, timepris eller materialer ændres", async () => {
    const { quoteId, items } = await newQuote([
      { description: "Maling", estimated_hours: 40, hourly_rate: 450, estimated_materials: 3_500 },
      { description: "Gulv", estimated_hours: 18, hourly_rate: 550, estimated_materials: 2_100 },
    ]);
    await updateQuoteItem(ORG, items[0]!.id, { estimatedHours: 30 });
    expect(await total(quoteId)).toBe(30 * 450 + 3_500 + 9_900 + 2_100);
    await updateQuoteItem(ORG, items[1]!.id, { hourlyRate: 600, estimatedMaterials: 2_500 });
    expect(await total(quoteId)).toBe(30 * 450 + 3_500 + 18 * 600 + 2_500);
  });

  it("ændres ikke af en ren tekstrettelse eller af faktiske tal (en importeret tilbudspris bevares)", async () => {
    const { quoteId, items } = await newQuote([{ description: "Maling", estimated_hours: 10, hourly_rate: 500, estimated_materials: 0 }]);
    fake.db.rows("construction.quotes").find((q) => q.id === quoteId)!.total_amount = 4_200;
    await updateQuoteItem(ORG, items[0]!.id, { description: "Maling af stue", actualHours: 12 });
    expect(await total(quoteId)).toBe(4_200);
  });

  it("genberegnes, når en linje slettes, og den sidste linje kan ikke slettes", async () => {
    const { quoteId, items } = await newQuote([
      { description: "Maling", estimated_hours: 10, hourly_rate: 500, estimated_materials: 1_000 },
      { description: "Rengøring", estimated_hours: 4, hourly_rate: 350, estimated_materials: 0 },
    ]);
    expect(await deleteQuoteItem(ORG, items[1]!.id)).toBe(true);
    expect(await total(quoteId)).toBe(6_000);
    await expect(deleteQuoteItem(ORG, items[0]!.id)).rejects.toThrow(LAST_QUOTE_ITEM_ERROR);
  });

  it("quotedPrice er total_amount, og linjernes sum, hvis den mangler", () => {
    const items = [item(10, 500, 1_000)];
    const quote = { id: "q", orgId: ORG, projectId: "p", version: 1, status: "udkast", sentAt: null, acceptedAt: null, notes: null, createdAt: "" };
    expect(quotedPrice({ quote: { ...quote, totalAmount: 4_200 }, items, totals: quoteTotals(items) })).toBe(4_200);
    expect(quotedPrice({ quote: { ...quote, totalAmount: null }, items, totals: quoteTotals(items) })).toBe(6_000);
  });
});

describe("moms", () => {
  it("er 25 % af beløbet ekskl. moms", () => {
    expect(withVat(1_000)).toEqual({ net: 1_000, vat: 250, gross: 1_250 });
    expect(withVat(38_000).gross).toBe(47_500);
  });

  it("afrundes til øre", () => {
    expect(withVat(99.99)).toEqual({ net: 99.99, vat: 25, gross: 124.99 });
    expect(withVat(0.1)).toEqual({ net: 0.1, vat: 0.03, gross: 0.13 });
  });
});

describe("afvigelse (compare_quote_to_actuals)", () => {
  it("24 timer à 450 kr. estimeret og 27 timer faktisk giver 3 timer og 1.350 kr. over, +12,5 %", () => {
    expect(deviation(24, 27)).toEqual({ estimated: 24, actual: 27, difference: 3, deviationPct: 12.5 });
    const line = item(24, 450, 0, { hours: 27 });
    expect(deviation(estimatedLineTotal(line), actualLineTotal(line))).toEqual({ estimated: 10_800, actual: 12_150, difference: 1_350, deviationPct: 12.5 });
  });

  it("uden faktiske tal er der ingen afvigelse, og med estimat på 0 ingen procent", () => {
    expect(deviation(10_800, null)).toEqual({ estimated: 10_800, actual: null, difference: null, deviationPct: null });
    expect(deviation(0, 500)).toEqual({ estimated: 0, actual: 500, difference: 500, deviationPct: null });
  });

  it("quoteActuals tæller kun linjer med faktiske tal", () => {
    const items = [item(24, 450, 0, { hours: 27 }), item(10, 500, 2_000)];
    const quote = { id: "q", orgId: ORG, projectId: "p", version: 1, totalAmount: 22_800, status: "accepteret", sentAt: null, acceptedAt: null, notes: null, createdAt: "" };
    expect(quoteActuals({ quote, items, totals: quoteTotals(items) })).toEqual({
      basedOnItems: 1,
      hours: 27,
      materials: 0,
      estimatedCost: 10_800,
      actualCost: 12_150,
      deviationPct: 12.5,
    });
  });
});

describe("statistik pr. projekttype (get_project_type_stats)", () => {
  // Afsluttede sager med ét accepteret tilbud; actual = faktiske timer på den eneste linje.
  function seedCompleted(rows: { m2: number; hours: number; rate: number; materials: number; actualHours?: number; type?: string; status?: string }[]) {
    for (const r of rows) {
      const [project] = fake.db.seed("construction.projects", [
        { org_id: ORG, title: "Sag", type: r.type ?? "fraflytning", square_meters: r.m2, status: r.status ?? "afsluttet" },
      ]);
      const [quote] = fake.db.seed("construction.quotes", [
        { org_id: ORG, project_id: project!.id, version: 1, status: "accepteret", total_amount: r.hours * r.rate + r.materials },
      ]);
      fake.db.seed("construction.quote_items", [
        { quote_id: quote!.id, description: "Linje", estimated_hours: r.hours, hourly_rate: r.rate, estimated_materials: r.materials, actual_hours: r.actualHours ?? null },
      ]);
    }
  }

  it("beregner gennemsnit over afsluttede sager af typen", async () => {
    seedCompleted([
      { m2: 50, hours: 40, rate: 500, materials: 5_000, actualHours: 44 }, // 25.000 kr., 500 kr./m²
      { m2: 100, hours: 60, rate: 500, materials: 10_000, actualHours: 54 }, // 40.000 kr., 400 kr./m²
      { m2: 80, hours: 30, rate: 500, materials: 0, type: "malerarbejde" }, // anden type
      { m2: 70, hours: 50, rate: 500, materials: 0, status: "i_gang" }, // ikke afsluttet
    ]);
    const stats = await getProjectTypeStats(ORG, " Fraflytning ");
    expect(stats.type).toBe("fraflytning");
    expect(stats.completedProjects).toBe(2);
    expect(stats.averages).toMatchObject({
      quotedTotal: { value: 32_500, basedOnProjects: 2 },
      quotedPricePerSquareMeter: { value: 450, basedOnProjects: 2 },
      estimatedHours: { value: 50, basedOnProjects: 2 },
      actualHours: { value: 49, basedOnProjects: 2 },
      squareMeters: { value: 75, basedOnProjects: 2 },
      estimatedMaterials: { value: 7_500, basedOnProjects: 2 },
    });
  });

  it("viser kendte typer, når der ingen afsluttede sager er af typen", async () => {
    seedCompleted([{ m2: 80, hours: 30, rate: 500, materials: 0, type: "malerarbejde" }]);
    const stats = await getProjectTypeStats(ORG, "badeværelse");
    expect(stats).toMatchObject({ completedProjects: 0, knownTypes: ["malerarbejde"] });
  });
});

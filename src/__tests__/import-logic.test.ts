import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";

// Import af historiske sager fra Excel/CSV: kolonnemapping, tal og datoer, gruppering af rækker i sager og dedup af kunder.
// Parsing og mapping er rene funktioner; selve importen kører mod en in-memory database.

const fake = vi.hoisted(() => ({ db: null as unknown as FakeDatabase }));
vi.mock("../db/supabase.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/supabase.js")>()),
  supabase: () => fake.db.client(),
  constructionDb: () => fake.db.client("construction"),
  syncDb: () => fake.db.client("sync"),
}));

const { buildImportPreview, detectMapping, parseDate, parseNumber } = await import("../connectors/construction/import.js");
const { customerKey, importProjects } = await import("../db/project-import.js");

const ORG = "00000000-0000-0000-0000-00000000000a";

const sheet = (headers: string[], rows: unknown[][]) => ({ name: "Ark1", headers, rows, rowNumbers: rows.map((_, i) => i + 2) });

beforeEach(() => {
  fake.db = new FakeDatabase();
});

describe("kolonnemapping", () => {
  it("genkender Adresse, m2 og Total", () => {
    expect(detectMapping(["Adresse", "m2", "Total"])).toEqual({ address: 0, squareMeters: 1, total: 2 });
  });

  it("genkender varianter og tegn som ² uanset store og små bogstaver", () => {
    expect(detectMapping(["SAGSADRESSE", "Areal (m²)", "Tilbudspris", "Kunde", "Timer"])).toEqual({
      address: 0,
      squareMeters: 1,
      total: 2,
      customer: 3,
      hours: 4,
    });
  });

  it("bruger hver kolonne højst én gang", () => {
    const mapping = detectMapping(["Pris", "Timepris"]);
    expect(mapping.total).toBe(0);
    expect(mapping.hourlyRate).toBe(1);
  });
});

describe("tal", () => {
  it.each([
    ["1.234,50", 1234.5],
    ["1,234.50", 1234.5],
    ["kr. 45.000,-", 45000],
    ["64,5", 64.5],
    ["12.500", 12500],
    ["65 m²", 65],
    [1234.5, 1234.5],
  ])("%s → %s", (input, expected) => {
    expect(parseNumber(input)).toBe(expected);
  });

  it("giver null for tekst uden tal og for tomme værdier", () => {
    expect(parseNumber("ukendt")).toBeNull();
    expect(parseNumber("")).toBeNull();
    expect(parseNumber(null)).toBeNull();
  });
});

describe("datoer", () => {
  it.each([
    ["14-03-2025", "2025-03-14"],
    ["14.3.25", "2025-03-14"],
    ["14/3/2025", "2025-03-14"],
    ["2025-03-14", "2025-03-14"],
    [45730, "2025-03-14"], // Excel-serienummer
  ])("%s → %s", (input, expected) => {
    expect(parseDate(input)).toBe(expected);
  });

  it("afviser umulige datoer", () => {
    expect(parseDate("31-02-2025")).toBeNull();
    expect(parseDate("ikke en dato")).toBeNull();
  });
});

describe("sager fra rækker", () => {
  const headers = ["Adresse", "Type", "m2", "Kunde", "Beskrivelse", "Timer", "Timepris", "Materialer"];

  it("springer rækker uden adresse over", () => {
    const preview = buildImportPreview(
      sheet(headers, [
        ["Vestergade 12", "fraflytning", 65, "Hansen A/S", "Maling", 20, 450, 3000],
        ["", "fraflytning", 70, "Holm", "Maling", 10, 450, 1000],
        [null, "badeværelse", 8, "Holm", "Fliser", 30, 500, 9000],
      ]),
    );
    expect(preview.projectCount).toBe(1);
    expect(preview.skippedRowCount).toBe(2);
    expect(preview.skippedRows.map((r) => r.row)).toEqual([3, 4]);
  });

  it("grupperer rækker med samme adresse i én sag med flere linjeposter", () => {
    const preview = buildImportPreview(
      sheet(headers, [
        ["Vestergade 12", "fraflytning", 65, "Hansen A/S", "Maling", 20, 450, 3000],
        ["vestergade  12", "fraflytning", 65, "Hansen A/S", "Gulvafslibning", 12, 550, 1500],
        ["Nørregade 4", "fraflytning", 50, "Holm", "Maling", 15, 450, 2000],
      ]),
    );
    expect(preview.projectCount).toBe(2);
    const vestergade = preview.projects.find((p) => p.address === "Vestergade 12")!;
    expect(vestergade.items.map((i) => i.description)).toEqual(["Maling", "Gulvafslibning"]);
    expect(vestergade.squareMeters).toBe(65);
  });
});

describe("kunder", () => {
  it("customerKey er ens for trimmede navne, store og små bogstaver og selskabsform", () => {
    const key = customerKey("Fjord Rådgivning A/S");
    expect(customerKey("  fjord rådgivning a/s ")).toBe(key);
    expect(customerKey("FJORD RÅDGIVNING")).toBe(key);
    expect(customerKey("Fjord Rådgivning ApS")).toBe(key);
    expect(customerKey("Fjord Byg A/S")).not.toBe(key);
  });

  it("importen opretter kun én kunde for varianter af samme navn og genbruger en eksisterende kunde", async () => {
    fake.db.seed("construction.customers", [{ org_id: ORG, name: "Holm I/S" }]);
    const project = (address: string, customerName: string) => ({
      title: `Fraflytning, ${address}`,
      address,
      type: "fraflytning",
      squareMeters: 60,
      customerName,
      startDate: "2026-09-01",
      completedDate: "2026-09-15",
      total: 30_000,
      items: [{ description: "Maling", trade: "maler", hours: 40, hourlyRate: 450, materials: 12_000 }],
    });
    const result = await importProjects(ORG, [
      project("Vestergade 12", "Fjord Rådgivning A/S"),
      project("Nørregade 4", " fjord rådgivning "),
      project("Østergade 1", "FJORD RÅDGIVNING APS"),
      project("Algade 9", "holm"),
    ]);
    expect(result).toMatchObject({ projects: 4, customersCreated: 1, customersReused: 1 });
    expect(fake.db.rows("construction.customers").map((c) => c.name).sort()).toEqual(["Fjord Rådgivning A/S", "Holm I/S"]);
  });
});

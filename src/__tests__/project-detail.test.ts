import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import cookieParser from "cookie-parser";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";

// Projektets detaljeside: analysen bag fanerne (db/project-analysis.ts: fase, KPI'er, forbrug pr. område, fakturering,
// indsigter og opmærksomhedspunkter), projektmapperne (lib/document-folders.ts) og GET /api/projects/:id med analysen.

const fake = vi.hoisted(() => ({ db: null as unknown as FakeDatabase, connectors: [] as string[] }));
vi.mock("../db/supabase.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/supabase.js")>()),
  supabase: () => fake.db.client(),
  constructionDb: () => fake.db.client("construction"),
  syncDb: () => fake.db.client("sync"),
}));
vi.mock("../tools/suggestions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tools/suggestions.js")>()),
  activeConnectors: async () => fake.connectors,
}));

vi.stubEnv("SESSION_SECRET", "test-secret");

const { analyzeProject, budgetCategories } = await import("../db/project-analysis.js");
type AnalysisInput = import("../db/project-analysis.js").AnalysisInput;
type AnalysisLine = import("../db/project-analysis.js").AnalysisLine;
const { folderFor } = await import("../lib/document-folders.js");
const { projectsRouter } = await import("../api/projects.js");
const { createSessionToken } = await import("../auth/session.js");

const NOW = new Date("2026-11-12T10:00:00Z");
const ctx = { now: NOW, pendingActions: 0, documentCount: 3, connectors: [] as string[] };

function line(fields: Partial<AnalysisLine>): AnalysisLine {
  const base = { description: "Linje", trade: null, estimatedHours: null, hourlyRate: null, estimatedMaterials: null, actualHours: null, actualMaterials: null, ...fields };
  const labor = (base.estimatedHours ?? 0) * (base.hourlyRate ?? 0);
  const estimatedCost = fields.estimatedCost ?? labor + (base.estimatedMaterials ?? 0);
  const started = base.actualHours !== null || base.actualMaterials !== null;
  const actualCost = fields.actualCost ?? (started ? (base.actualHours ?? 0) * (base.hourlyRate ?? 0) + (base.actualMaterials ?? 0) : null);
  return { ...base, estimatedCost, actualCost };
}

function input(fields: Partial<AnalysisInput> = {}): AnalysisInput {
  return {
    status: "i_gang",
    completedAt: null,
    createdAt: "2026-03-02T08:00:00Z",
    deadline: null,
    quote: { id: "q", version: 1, status: "accepteret", amount: 100_000 },
    externalRef: null,
    budget: { total: 100_000, spent: 40_000, started: 50_000 },
    invoicing: null,
    lines: [],
    invoices: [],
    ...fields,
  };
}

describe("budgetCategories", () => {
  it("deler linjerne i arbejdsløn, materialer, underentreprenører og materiel ud fra beskrivelse og fag", () => {
    const totals = budgetCategories([
      line({ description: "Maling", estimatedHours: 10, hourlyRate: 500, estimatedMaterials: 2_000, actualHours: 12, actualMaterials: 2_500 }),
      line({ description: "Elarbejde", trade: "Underentreprenør", estimatedCost: 8_000, actualCost: 9_000 }),
      line({ description: "Stillads, leje", estimatedCost: 3_000 }),
      line({ description: "Samlet pris", estimatedCost: 1_500 }),
    ]);
    expect(totals.labor).toEqual({ budget: 6_500, spent: 6_000, startedBudget: 5_000 });
    expect(totals.materials).toEqual({ budget: 2_000, spent: 2_500, startedBudget: 2_000 });
    expect(totals.subcontractors).toEqual({ budget: 8_000, spent: 9_000, startedBudget: 8_000 });
    expect(totals.equipment).toEqual({ budget: 3_000, spent: 0, startedBudget: 0 });
  });
});

describe("analyzeProject", () => {
  it("giver fase, KPI'er og fakturering ud fra tilbud, faktiske tal og fakturaer", () => {
    const result = analyzeProject(
      input({
        deadline: "2027-02-15",
        lines: [line({ estimatedHours: 100, hourlyRate: 500, actualHours: 60 }), line({ estimatedMaterials: 50_000, actualMaterials: 10_000 })],
        invoicing: { invoiceCount: 1, invoiced: 25_000, paid: 25_000, outstanding: 0, overdue: 0 },
      }),
      { ...ctx, connectors: ["dinero", "ordrestyring"] },
    );
    expect(result.stage).toBe("udforelse");
    expect(result.kpis).toEqual({
      coverage: null,
      budget: { spent: 40_000, total: 100_000, pct: 40 },
      hours: { actual: 60, budget: 100 },
      progress: { pct: 50, startDate: "2026-03-02", endDate: "2027-02-15" },
    });
    // Kontraktsum inkl. moms 125.000; 50 % udført = 62.500, heraf 25.000 faktureret.
    expect(result.economy.billing).toEqual({ contractExVat: 100_000, contract: 125_000, invoiced: 25_000, unbilled: 37_500 });
    expect(result.economy.categories.map((c) => [c.key, c.budget, c.spent])).toEqual([
      ["labor", 50_000, 30_000],
      ["materials", 50_000, 10_000],
      ["subcontractors", 0, 0],
      ["equipment", 0, 0],
    ]);
    expect(result.integrations).toEqual({ economy: true, documents: false, erp: true });
    expect(result.insights).toEqual([]);
    expect(result.attention).toEqual([]);
  });

  it("viser indsigter kun ved afvigelser: forbrug over budget pr. område, samlet overskridelse og nær deadline", () => {
    const result = analyzeProject(
      input({
        deadline: "2026-11-20",
        budget: { total: 100_000, spent: 105_000, started: 90_000 },
        lines: [line({ estimatedMaterials: 10_000, actualMaterials: 11_200 }), line({ estimatedHours: 10, hourlyRate: 500, actualHours: 10 })],
      }),
      ctx,
    );
    expect(result.insights).toEqual([
      { tone: "warning", text: "Materialer 12 % over budget på de registrerede linjer — overvej at genforhandle med leverandøren." },
      { tone: "danger", text: "Budgettet er overskredet med 5.000 kr." },
      { tone: "warning", text: "Deadline om 8 dage (20. november 2026)." },
    ]);
    expect(result.phaseStatus).toBe("at_risk");
  });

  it("samler det, der kræver opmærksomhed: godkendelser, forfaldne fakturaer, passeret deadline og manglende dokumenter", () => {
    const result = analyzeProject(
      input({ deadline: "2026-11-01", invoices: [{ number: "1042", amount: 12_500, currency: "DKK", status: "overdue", dueDate: "2026-10-30" }] }),
      { ...ctx, pendingActions: 2, documentCount: 0 },
    );
    expect(result.attention.map((a) => [a.kind, a.target])).toEqual([
      ["approvals", "approvals"],
      ["overdue_invoice", "okonomi"],
      ["deadline", null],
      ["no_documents", "dokumenter"],
    ]);
    expect(result.attention[1]!.text).toBe("Faktura 1042 er forfalden (12.500 kr.) siden 30. oktober 2026");
  });

  it("et afleveret projekt uden fakturaer kræver opmærksomhed; tilbud, færdige og annullerede har ingen fase", () => {
    const delivered = analyzeProject(input({ status: "afsluttet", completedAt: "2026-11-01T12:00:00Z" }), ctx);
    expect(delivered.stage).toBe("aflevering");
    expect(delivered.attention.map((a) => a.kind)).toEqual(["not_invoiced"]);
    expect(analyzeProject(input({ status: "tilbud_sendt", quote: { id: "q", version: 1, status: "sendt", amount: 1 } }), ctx)).toMatchObject({ stage: "tilbud", phase: null, progress: null, kpis: { progress: null } });
    expect(analyzeProject(input({ status: "afsluttet", completedAt: "2020-01-01T12:00:00Z" }), ctx).stage).toBe("faerdig");
    expect(analyzeProject(input({ status: "annulleret" }), ctx).stage).toBe("annulleret");
  });

  it("uden tilbud og timer er budget, timer og fakturering tomme i stedet for nul", () => {
    const result = analyzeProject(input({ quote: null, budget: null, lines: [] }), ctx);
    expect(result.kpis.budget).toBeNull();
    expect(result.kpis.hours).toBeNull();
    expect(result.economy.billing).toEqual({ contractExVat: null, contract: null, invoiced: 0, unbilled: null });
  });
});

describe("folderFor", () => {
  it("lægger dokumenter i projektmapperne ud fra filnavnet", () => {
    expect(folderFor("Byggetilladelse Frederiksberg Kommune.pdf")).toBe("04");
    expect(folderFor("Referat byggemøde 3.docx")).toBe("11");
    expect(folderFor("Faktura 1042.pdf")).toBe("05");
    expect(folderFor("Følgeseddel Stark.pdf")).toBe("08");
    expect(folderFor("Entreprisekontrakt underskrevet.pdf")).toBe("01");
    expect(folderFor("Hovedtidsplan.xlsx")).toBe("06");
    expect(folderFor("APV tagarbejde.pdf")).toBe("10");
    expect(folderFor("D&V-vejledning ventilation.pdf")).toBe("13");
    expect(folderFor("Plantegning stue.pdf")).toBe("03");
  });

  it("billeder uden et sigende navn lander i Foto og dokumentation, resten i Projektmateriale", () => {
    expect(folderFor("IMG_2041.jpg", "image")).toBe("12");
    expect(folderFor("Noter.pdf", "pdf")).toBe("03");
  });
});

const ORG_A = "00000000-0000-0000-0000-00000000000a";
const ORG_B = "00000000-0000-0000-0000-00000000000b";
const USER_A = "kontor@firma-a.dk";
const USER_B = "kontor@firma-b.dk";

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const app = express();
  app.use(cookieParser());
  app.use(projectsRouter);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

const api = (path: string, user: string | null) => fetch(`${baseUrl}${path}`, { headers: user ? { cookie: `session=${createSessionToken(user)}` } : {} });

beforeEach(() => {
  fake.db = new FakeDatabase();
  fake.connectors = [];
  fake.db.seed("organizations", [
    { id: ORG_A, name: "Firma A", theme: {}, active: true },
    { id: ORG_B, name: "Firma B", theme: {}, active: true },
  ]);
  fake.db.seed("users", [
    { email: USER_A, role: "user", active: true, org_id: ORG_A },
    { email: USER_B, role: "user", active: true, org_id: ORG_B },
  ]);
});

describe("GET /api/projects/:id", () => {
  it("returnerer projektet med analysen, ventende godkendelser og forbindelser for egen organisation", async () => {
    fake.connectors = ["economic"];
    const [project] = fake.db.seed("construction.projects", [{ org_id: ORG_A, title: "Havnegade 14", status: "i_gang", created_at: "2026-03-02T08:00:00Z" }]);
    const [quote] = fake.db.seed("construction.quotes", [{ org_id: ORG_A, project_id: project!.id, version: 1, status: "accepteret" }]);
    fake.db.seed("construction.quote_items", [
      { quote_id: quote!.id, description: "Maling", estimated_hours: 20, hourly_rate: 500, estimated_materials: 0, actual_hours: 10, actual_materials: null },
      { quote_id: quote!.id, description: "Gulvslibning", estimated_hours: 20, hourly_rate: 500, estimated_materials: 0, actual_hours: null, actual_materials: null },
    ]);
    fake.db.seed("agent_actions", [
      { org_id: ORG_A, action_type: "quote_send", status: "pending_approval", related_ids: { quote_id: quote!.id }, draft: {} },
      { org_id: ORG_A, action_type: "quote_send", status: "pending_approval", related_ids: { project_id: "andet" }, draft: {} },
    ]);

    const res = await api(`/api/projects/${project!.id}`, USER_A);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { title: string; analysis: Record<string, any> };
    expect(body.title).toBe("Havnegade 14");
    expect(body.analysis).toMatchObject({
      stage: "udforelse",
      progress: 50,
      kpis: { hours: { actual: 10, budget: 40 }, budget: { spent: 5_000, total: 20_000, pct: 25 } },
      integrations: { economy: true, documents: false, erp: false },
    });
    expect(body.analysis.attention.map((a: { kind: string }) => a.kind)).toEqual(["approvals", "no_documents"]);

    expect((await api(`/api/projects/${project!.id}`, USER_B)).status).toBe(404);
  });
});

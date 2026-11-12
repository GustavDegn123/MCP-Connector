import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import cookieParser from "cookie-parser";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";

// Projekter-siden (GET /api/projects-page/list): aktive sager i faserne Ordre → Udførelse → Aflevering → Garantiperiode
// med fremdrift, budgetforbrug og status ud fra budget, tid og risiko. Kun egen organisation.

const fake = vi.hoisted(() => ({ db: null as unknown as FakeDatabase }));
vi.mock("../db/supabase.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/supabase.js")>()),
  supabase: () => fake.db.client(),
  constructionDb: () => fake.db.client("construction"),
  syncDb: () => fake.db.client("sync"),
}));

vi.stubEnv("SESSION_SECRET", "test-secret");

const { projectsPageRouter, phaseOf, progressOf, statusOf } = await import("../api/projects-page.js");
const { createSessionToken } = await import("../auth/session.js");

const ORG_A = "00000000-0000-0000-0000-00000000000a";
const ORG_B = "00000000-0000-0000-0000-00000000000b";
const USER_A = "kontor@firma-a.dk";
const USER_B = "kontor@firma-b.dk";
const NOW = new Date("2026-11-12T10:00:00Z");
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const dateIn = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

describe("phaseOf", () => {
  const quote = (status: string) => ({ id: "q", version: 1, status, amount: 30_000 });
  const ref = { system: "ordrestyring" as const, caseId: "1", caseNumber: "2026-040", debtorId: null, syncedAt: "2026-11-01T00:00:00Z" };
  type Fields = { quote?: ReturnType<typeof quote> | null; externalRef?: typeof ref | null };
  const p = (status: string, completedAt: string | null = null, { quote = null, externalRef = null }: Fields = {}) => ({ status, completedAt, createdAt: "2026-01-10T08:00:00Z", quote, externalRef });

  it("kun vundne tilbud er projekter: tilbud i Sendt, Forhandling eller som udkast er ikke", () => {
    expect(phaseOf(p("ny"), NOW)).toBeNull();
    expect(phaseOf(p("ny", null, { quote: quote("udkast") }), NOW)).toBeNull();
    expect(phaseOf(p("tilbud_sendt", null, { quote: quote("sendt") }), NOW)).toBeNull();
    expect(phaseOf(p("tilbud_sendt", null, { quote: quote("afvist") }), NOW)).toBeNull();
  });

  it("vundne tilbud starter i Ordre: accepteret tilbud, accepteret sag eller sag oprettet i sagssystemet", () => {
    expect(phaseOf(p("tilbud_sendt", null, { quote: quote("accepteret") }), NOW)).toBe("ordre");
    expect(phaseOf(p("accepteret"), NOW)).toBe("ordre");
    expect(phaseOf(p("tilbud_sendt", null, { quote: quote("sendt"), externalRef: ref }), NOW)).toBe("ordre");
    expect(phaseOf(p("i_gang"), NOW)).toBe("udforelse");
    expect(phaseOf(p("annulleret", null, { quote: quote("accepteret") }), NOW)).toBeNull();
  });

  it("afsluttede er i Aflevering i 30 dage, derefter i garantiperioden i 5 år og så færdige", () => {
    expect(phaseOf(p("afsluttet", "2026-10-20T12:00:00Z"), NOW)).toBe("aflevering");
    expect(phaseOf(p("afsluttet", "2026-10-13T12:00:00Z"), NOW)).toBe("aflevering");
    expect(phaseOf(p("afsluttet", "2026-10-12T12:00:00Z"), NOW)).toBe("garantiperiode");
    expect(phaseOf(p("afsluttet", "2021-11-12T12:00:00Z"), NOW)).toBe("garantiperiode");
    expect(phaseOf(p("afsluttet", "2021-11-11T12:00:00Z"), NOW)).toBeNull();
  });
});

describe("progressOf", () => {
  it("er 0 i Ordre, 100 fra Aflevering og under udførelsen andelen af estimatet med faktiske tal (højst 99)", () => {
    const budget = { total: 100_000, spent: 30_000, started: 62_000 };
    expect(progressOf("ordre", budget)).toBe(0);
    expect(progressOf("udforelse", budget)).toBe(62);
    expect(progressOf("udforelse", { ...budget, started: 100_000 })).toBe(99);
    expect(progressOf("udforelse", null)).toBeNull();
    expect(progressOf("aflevering", null)).toBe(100);
    expect(progressOf("garantiperiode", budget)).toBe(100);
  });
});

describe("statusOf", () => {
  const base = { deadline: null, budget: null, invoicing: null };
  const budget = (spent: number) => ({ total: 100_000, spent, started: spent });

  it("på sporet under 80 % budget, hold øje fra 80 %, i risiko over 100 %", () => {
    expect(statusOf({ ...base, budget: budget(79_000) }, "udforelse", NOW)).toBe("on_track");
    expect(statusOf({ ...base, budget: budget(80_000) }, "udforelse", NOW)).toBe("watch");
    expect(statusOf({ ...base, budget: budget(100_000) }, "udforelse", NOW)).toBe("watch");
    expect(statusOf({ ...base, budget: budget(100_001) }, "udforelse", NOW)).toBe("at_risk");
  });

  it("deadline inden for 14 dage er hold øje, passeret deadline er i risiko, men kun før afleveringen", () => {
    expect(statusOf({ ...base, deadline: "2026-11-26" }, "udforelse", NOW)).toBe("watch");
    expect(statusOf({ ...base, deadline: "2026-11-27" }, "udforelse", NOW)).toBe("on_track");
    expect(statusOf({ ...base, deadline: "2026-11-11" }, "ordre", NOW)).toBe("at_risk");
    expect(statusOf({ ...base, deadline: "2026-11-11" }, "aflevering", NOW)).toBe("on_track");
  });

  it("forfaldne fakturaer er i risiko", () => {
    const invoicing = { invoiceCount: 1, invoiced: 10_000, paid: 0, outstanding: 10_000, overdue: 10_000 };
    expect(statusOf({ ...base, invoicing }, "garantiperiode", NOW)).toBe("at_risk");
  });
});

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const app = express();
  app.use(cookieParser());
  app.use(projectsPageRouter);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

function api(path: string, user: string | null) {
  return fetch(`${baseUrl}${path}`, { headers: user ? { cookie: `session=${createSessionToken(user)}` } : {} });
}

type Item = { estimated_hours?: number; hourly_rate?: number; estimated_materials?: number; actual_hours?: number | null; actual_materials?: number | null };

function seedProject(org: string, fields: Record<string, unknown>, items: Item[] = [], quoteStatus = "accepteret") {
  const [project] = fake.db.seed("construction.projects", [{ org_id: org, created_at: "2026-03-02T08:00:00Z", ...fields }]);
  if (items.length) {
    const [quote] = fake.db.seed("construction.quotes", [{ org_id: org, project_id: project!.id, version: 1, status: quoteStatus }]);
    fake.db.seed(
      "construction.quote_items",
      items.map((i) => ({ quote_id: quote!.id, description: "Linje", estimated_hours: 0, hourly_rate: 0, estimated_materials: 0, actual_hours: null, actual_materials: null, ...i })),
    );
  }
  return project!.id as string;
}

type ListResponse = { projects: Record<string, any>[]; counts: Record<string, number> };

beforeEach(() => {
  fake.db = new FakeDatabase();
  fake.db.seed("organizations", [
    { id: ORG_A, name: "Firma A", theme: {}, active: true },
    { id: ORG_B, name: "Firma B", theme: {}, active: true },
  ]);
  fake.db.seed("users", [
    { email: USER_A, role: "user", active: true, org_id: ORG_A },
    { email: USER_B, role: "user", active: true, org_id: ORG_B },
  ]);
});

describe("GET /api/projects-page/list", () => {
  it("returnerer en tom liste med nul i alle tællere, når organisationen ingen aktive projekter har", async () => {
    seedProject(ORG_A, { title: "Tabt", status: "annulleret" });
    seedProject(ORG_A, { title: "Gammel", status: "afsluttet", completed_at: "2019-05-01T12:00:00Z" });
    const res = await api("/api/projects-page/list", USER_A);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ projects: [], counts: { all: 0, ordre: 0, udforelse: 0, aflevering: 0, garantiperiode: 0 } });
  });

  it("viser aktive projekter med fase, fremdrift, budget og status, kun fra egen organisation", async () => {
    const [customer] = fake.db.seed("construction.customers", [{ org_id: ORG_A, name: "Byg A/S" }]);
    const id = seedProject(ORG_A, { title: "Havnegade 14", type: "kontorombygning", status: "i_gang", customer_id: customer!.id, deadline: "2027-02-15" }, [
      // Estimat 100.000: 62.000 har faktiske tal for 85.000 (85 % brugt → hold øje).
      { estimated_hours: 100, hourly_rate: 620, actual_hours: 100, actual_materials: 23_000 },
      { estimated_materials: 38_000 },
    ]);
    seedProject(ORG_A, { title: "Egevej 4", status: "accepteret" }, [{ estimated_materials: 186_400 }]);
    // Sendte tilbud og nye henvendelser er ikke projekter endnu.
    seedProject(ORG_A, { title: "Kælderrenovering", status: "tilbud_sendt" }, [{ estimated_materials: 78_500 }], "sendt");
    seedProject(ORG_A, { title: "Ny henvendelse", status: "ny" });
    // Accepteret tilbud på en sag, hvis status ikke er fulgt med, er vundet.
    seedProject(ORG_A, { title: "Gammel Kongevej", status: "tilbud_sendt" }, [{ estimated_materials: 50_000 }], "accepteret");
    seedProject(ORG_A, { title: "Skolevej 2", status: "afsluttet", completed_at: daysAgo(5) });
    seedProject(ORG_A, { title: "Parkvej 9", status: "afsluttet", completed_at: daysAgo(400) });
    seedProject(ORG_B, { title: "Fremmed", status: "i_gang" });

    const res = await api("/api/projects-page/list", USER_A);
    expect(res.status).toBe(200);
    const body = (await res.json()) as ListResponse;
    expect(body.counts).toEqual({ all: 5, ordre: 2, udforelse: 1, aflevering: 1, garantiperiode: 1 });
    expect(body.projects.map((p) => p.name)).toEqual(["Egevej 4", "Gammel Kongevej", "Havnegade 14", "Parkvej 9", "Skolevej 2"]);
    expect(body.projects.find((p) => p.id === id)).toEqual({
      id,
      number: null,
      slug: id,
      name: "Havnegade 14",
      type: "Kontorombygning",
      client: "Byg A/S",
      phase: "udforelse",
      progress: 62,
      budgetSpent: 85_000,
      budgetTotal: 100_000,
      currency: "DKK",
      status: "watch",
      manager: null,
      startDate: "2026-03",
      endDate: "2027-02",
      warrantyEndDate: null,
    });
    expect(body.projects.find((p) => p.name === "Egevej 4")).toMatchObject({ phase: "ordre", progress: 0, budgetSpent: 0, budgetTotal: 186_400, status: "on_track" });
    expect(body.projects.find((p) => p.name === "Parkvej 9")).toMatchObject({ phase: "garantiperiode", progress: 100, budgetTotal: null });
    expect(body.projects.find((p) => p.name === "Parkvej 9")!.warrantyEndDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("filtrerer på fase uden at ændre tællerne og sorterer efter navn, fase, budget og fremdrift", async () => {
    seedProject(ORG_A, { title: "Bøgevej", status: "i_gang" }, [{ estimated_materials: 100_000, actual_materials: 90_000 }]);
    seedProject(ORG_A, { title: "Ahornvej", status: "i_gang" }, [{ estimated_materials: 100_000, actual_materials: 10_000 }, { estimated_materials: 100_000 }]);
    seedProject(ORG_A, { title: "Cedervej", status: "accepteret", deadline: dateIn(60) });

    const filtered = (await (await api("/api/projects-page/list?phase=udforelse", USER_A)).json()) as ListResponse;
    expect(filtered.projects.map((p) => p.name)).toEqual(["Ahornvej", "Bøgevej"]);
    expect(filtered.counts).toEqual({ all: 3, ordre: 1, udforelse: 2, aflevering: 0, garantiperiode: 0 });

    const names = async (query: string) => ((await (await api(`/api/projects-page/list?${query}`, USER_A)).json()) as ListResponse).projects.map((p) => p.name);
    expect(await names("direction=desc")).toEqual(["Cedervej", "Bøgevej", "Ahornvej"]);
    expect(await names("sort=phase")).toEqual(["Cedervej", "Ahornvej", "Bøgevej"]);
    // Budget efter forbrug i procent (5 % og 90 %); uden budget sidst.
    expect(await names("sort=budget&direction=desc")).toEqual(["Bøgevej", "Ahornvej", "Cedervej"]);
    expect(await names("sort=progress")).toEqual(["Cedervej", "Ahornvej", "Bøgevej"]);
  });

  it("afviser ukendte parametre og kræver login", async () => {
    expect((await api("/api/projects-page/list?phase=faerdig", USER_A)).status).toBe(400);
    expect((await api("/api/projects-page/list?sort=pris", USER_A)).status).toBe(400);
    expect((await api("/api/projects-page/list", null)).status).toBe(401);
  });
});

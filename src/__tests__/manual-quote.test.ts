import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import cookieParser from "cookie-parser";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";

// Tilbud direkte fra brugeren, uden henvendelse (POST /api/quotes og POST /api/projects/:id/quotes), med kundesøgning og
// opgavetyper til dialogen. Rigtige HTTP-requests mod quotesRouter; in-memory database; BBR-opslaget er mocket.

const fake = vi.hoisted(() => ({ db: null as unknown as FakeDatabase, failItems: false, bbrCalls: [] as string[] }));
vi.mock("../db/supabase.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/supabase.js")>()),
  supabase: () => fake.db.client(),
  constructionDb: () => fake.db.client("construction"),
  syncDb: () => fake.db.client("sync"),
}));
vi.mock("../connectors/bbr/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../connectors/bbr/api.js")>()),
  lookupBbr: async (address: string) => {
    fake.bbrCalls.push(address);
    return { found: false, message: "test" };
  },
}));
vi.mock("../db/quote-items.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../db/quote-items.js")>();
  return {
    ...original,
    createQuoteItems: async (...args: Parameters<typeof original.createQuoteItems>) => {
      if (fake.failItems) throw new Error("linjerne kunne ikke gemmes");
      return original.createQuoteItems(...args);
    },
  };
});

vi.stubEnv("SESSION_SECRET", "test-secret");

const { quotesRouter } = await import("../api/quotes.js");
const { createSessionToken } = await import("../auth/session.js");

const ORG_A = "00000000-0000-0000-0000-00000000000a";
const ORG_B = "00000000-0000-0000-0000-00000000000b";
const USER_A = "kontor@firma-a.dk";
const USER_B = "kontor@firma-b.dk";

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(quotesRouter);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

function api(path: string, user: string | null, body?: unknown) {
  return fetch(`${baseUrl}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...(user ? { cookie: `session=${createSessionToken(user)}` } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const rows = (table: string) => fake.db.rows(`construction.${table}`);

beforeEach(() => {
  fake.db = new FakeDatabase();
  fake.failItems = false;
  fake.bbrCalls = [];
  fake.db.seed("organizations", [
    { id: ORG_A, name: "Firma A", theme: {}, active: true, enabled_personal_connectors: [] },
    { id: ORG_B, name: "Firma B", theme: {}, active: true, enabled_personal_connectors: [] },
  ]);
  fake.db.seed("users", [
    { email: USER_A, role: "user", active: true, org_id: ORG_A },
    { email: USER_B, role: "user", active: true, org_id: ORG_B },
  ]);
  fake.db.seed("construction.pricing_rules", [
    { org_id: ORG_A, project_type: "malerarbejde", unit: "m2", default_price_per_unit: 300, material_pct: 0.4, labor_pct: 0.5, margin_pct: 0.1 },
    { org_id: ORG_B, project_type: "tag", unit: "m2", default_price_per_unit: 1500, material_pct: 0.4, labor_pct: 0.5, margin_pct: 0.1 },
  ]);
});

describe("POST /api/quotes", () => {
  it("opretter ny kunde, manuel sag og et udkast med prisen fra estimatet, når opgavetype og m² er givet", async () => {
    const res = await api("/api/quotes", USER_A, {
      customer: { name: "Hansen Ejendomme", email: "hansen@ejendom.dk", phone: "", address: "Vestergade 12, 8000 Aarhus C" },
      project: { type: "malerarbejde", squareMeters: 80, description: "Maling af vægge og lofter i lejligheden" },
    });
    expect(res.status).toBe(201);
    const created = await res.json();
    expect(created).toMatchObject({ quoteId: expect.any(String), customerExisting: false, amountExclVat: 24_000 });

    const [customer] = rows("customers");
    expect(customer).toMatchObject({ org_id: ORG_A, name: "Hansen Ejendomme", email: "hansen@ejendom.dk", phone: null });
    const [project] = rows("projects");
    // Uden titel: opgavetype og adresse; adressen arves fra kunden, når opgaven ikke har sin egen.
    expect(project).toMatchObject({ org_id: ORG_A, source: "manual", customer_id: customer!.id, title: "Malerarbejde, Vestergade 12, 8000 Aarhus C", type: "malerarbejde", square_meters: 80 });
    const [quote] = rows("quotes");
    expect(quote).toMatchObject({ id: created.quoteId, project_id: project!.id, version: 1 });
    expect(rows("quote_items")).toEqual([expect.objectContaining({ quote_id: quote!.id, description: "Maling af vægge og lofter i lejligheden", fixed_price: 24_000 })]);
    expect(fake.bbrCalls).toEqual(["Vestergade 12, 8000 Aarhus C"]);
    // Ingen henvendelse er involveret.
    expect(fake.db.rows("inbox_items")).toHaveLength(0);
  });

  it("uden opgavetype og m²: én linje uden pris", async () => {
    const res = await api("/api/quotes", USER_A, { customer: { name: "Privat kunde" }, project: {} });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ amountExclVat: null });
    expect(rows("projects")[0]).toMatchObject({ title: "Tilbud til Privat kunde", source: "manual" });
    expect(rows("quote_items")).toEqual([expect.objectContaining({ description: "Tilbud til Privat kunde", fixed_price: null })]);
  });

  it("bruger en valgt kunde fra organisationen", async () => {
    const [customer] = fake.db.seed("construction.customers", [{ org_id: ORG_A, name: "Eksisterende ApS", email: "e@firma.dk" }]);
    const res = await api("/api/quotes", USER_A, { customer: { customerId: customer!.id }, project: { address: "Havnegade 1" } });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ customerId: customer!.id, customerExisting: true });
    expect(rows("customers")).toHaveLength(1);
  });

  it("afviser en kunde fra en anden organisation (404) og opretter intet", async () => {
    const [other] = fake.db.seed("construction.customers", [{ org_id: ORG_B, name: "Andens kunde" }]);
    const res = await api("/api/quotes", USER_A, { customer: { customerId: other!.id }, project: {} });
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe("Kunden findes ikke.");
    expect(rows("projects")).toHaveLength(0);
    expect(rows("quotes")).toHaveLength(0);
  });

  it("genbruger en eksisterende kunde med samme email og udfylder kun tomme felter", async () => {
    fake.db.seed("construction.customers", [{ org_id: ORG_A, name: "Hansen Ejendomme ApS", email: "hansen@ejendom.dk", phone: "11223344" }]);
    const res = await api("/api/quotes", USER_A, { customer: { name: "Hansen", email: "HANSEN@ejendom.dk", phone: "99999999", address: "Ny vej 2" } });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ customerExisting: true });
    expect(rows("customers")).toEqual([expect.objectContaining({ name: "Hansen Ejendomme ApS", phone: "11223344", address: "Ny vej 2" })]);
  });

  it("rydder op, når linjerne ikke kan gemmes: ingen kunde, sag eller tilbud bliver liggende", async () => {
    fake.failItems = true;
    const res = await api("/api/quotes", USER_A, { customer: { name: "Ny kunde" }, project: { type: "malerarbejde", squareMeters: 10 } });
    expect(res.status).toBe(500);
    expect(rows("customers")).toHaveLength(0);
    expect(rows("projects")).toHaveLength(0);
    expect(rows("quotes")).toHaveLength(0);
  });

  it("validerer input og kræver login", async () => {
    expect((await api("/api/quotes", USER_A, { customer: { name: " " } })).status).toBe(400);
    expect((await api("/api/quotes", USER_A, { customer: { name: "X", email: "ikke-en-email" } })).status).toBe(400);
    expect((await api("/api/quotes", USER_A, { customer: { customerId: "ikke-et-id" } })).status).toBe(400);
    expect((await api("/api/quotes", USER_A, { customer: { name: "X" }, project: { squareMeters: -5 } })).status).toBe(400);
    expect((await api("/api/quotes", null, { customer: { name: "X" } })).status).toBe(401);
    expect(rows("quotes")).toHaveLength(0);
  });
});

describe("POST /api/projects/:id/quotes", () => {
  it("laver næste tilbudsversion på sagen, prissat ud fra sagens type og areal", async () => {
    const [customer] = fake.db.seed("construction.customers", [{ org_id: ORG_A, name: "Kunde" }]);
    const [project] = fake.db.seed("construction.projects", [{ org_id: ORG_A, customer_id: customer!.id, title: "Maling", type: "malerarbejde", square_meters: 20, notes: "Stue og køkken\nEkstra note" }]);
    fake.db.seed("construction.quotes", [{ org_id: ORG_A, project_id: project!.id, version: 1, status: "sendt" }]);
    const res = await api(`/api/projects/${project!.id}/quotes`, USER_A, {});
    expect(res.status).toBe(201);
    const { quoteId, amountExclVat } = await res.json();
    expect(amountExclVat).toBe(6_000);
    expect(rows("quotes").find((q) => q.id === quoteId)).toMatchObject({ version: 2 });
    expect(rows("quote_items")).toEqual([expect.objectContaining({ quote_id: quoteId, description: "Stue og køkken", fixed_price: 6_000 })]);
  });

  it("kun egen organisations sager, og sagen skal have en kunde", async () => {
    const [other] = fake.db.seed("construction.projects", [{ org_id: ORG_B, title: "Andens sag" }]);
    expect((await api(`/api/projects/${other!.id}/quotes`, USER_A, {})).status).toBe(404);
    const [noCustomer] = fake.db.seed("construction.projects", [{ org_id: ORG_A, title: "Uden kunde" }]);
    expect((await api(`/api/projects/${noCustomer!.id}/quotes`, USER_A, {})).status).toBe(409);
    expect(rows("quotes")).toHaveLength(0);
  });
});

describe("Dialogens opslag", () => {
  it("GET /api/customers søger kun i egen organisation", async () => {
    fake.db.seed("construction.customers", [
      { org_id: ORG_A, name: "Hansen Tømrer", email: "h@a.dk" },
      { org_id: ORG_A, name: "Jensen VVS" },
      { org_id: ORG_B, name: "Hansen Andet Firma" },
    ]);
    const all = await (await api("/api/customers", USER_A)).json();
    expect(all.customers.map((c: { name: string }) => c.name)).toEqual(["Hansen Tømrer", "Jensen VVS"]);
    const found = await (await api("/api/customers?search=hansen", USER_A)).json();
    expect(found.customers).toEqual([expect.objectContaining({ name: "Hansen Tømrer", email: "h@a.dk" })]);
  });

  it("GET /api/pricing-rules giver organisationens opgavetyper", async () => {
    expect(await (await api("/api/pricing-rules", USER_A)).json()).toEqual({ projectTypes: [{ type: "malerarbejde", unit: "m2" }] });
    expect(await (await api("/api/pricing-rules", USER_B)).json()).toEqual({ projectTypes: [{ type: "tag", unit: "m2" }] });
  });
});

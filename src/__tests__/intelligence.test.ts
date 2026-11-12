import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import cookieParser from "cookie-parser";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";

// Intelligens (GET/POST/PUT/DELETE /api/intelligence): vidensbasen med skabeloner, erfaringstal, regler og standarder.
// Tællere pr. kategori, filtre, områder der passer til kategorien, links mellem regler og erfaringstal, vedhæftede filer og
// org-isolation. Databasen er in-memory; session og org-opslag er de rigtige.

const fake = vi.hoisted(() => ({ db: null as unknown as FakeDatabase }));
vi.mock("../db/supabase.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/supabase.js")>()),
  supabase: () => fake.db.client(),
  constructionDb: () => fake.db.client("construction"),
  syncDb: () => fake.db.client("sync"),
}));

vi.stubEnv("SESSION_SECRET", "test-secret");

const { intelligenceRouter } = await import("../api/intelligence.js");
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
  app.use(intelligenceRouter);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

function api(path: string, user: string | null, init: { method?: string; body?: unknown } = {}) {
  return fetch(`${baseUrl}${path}`, {
    method: init.method ?? "GET",
    headers: { ...(user ? { cookie: `session=${createSessionToken(user)}` } : {}), ...(init.body ? { "Content-Type": "application/json" } : {}) },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
}

type Item = { id: string; category: string; name: string; area: string | null; owner: string; usageCount: number; links: { id: string; name: string }[]; linkedFrom: { id: string }[]; document: { id: string; fileName: string } | null };
const create = async (body: Record<string, unknown>, user = USER_A) => (await (await api("/api/intelligence", user, { method: "POST", body })).json()) as { item: Item };
const list = async (query = "", user = USER_A) => (await (await api(`/api/intelligence${query}`, user)).json()) as { items: Item[]; counts: Record<string, number> };

beforeEach(() => {
  fake.db = new FakeDatabase();
  fake.db.seed("organizations", [
    { id: ORG_A, name: "Firma A", theme: {}, active: true },
    { id: ORG_B, name: "Firma B", theme: {}, active: true },
  ]);
  fake.db.seed("users", [
    { email: USER_A, display_name: "Mette Kontor", role: "user", active: true, org_id: ORG_A },
    { email: USER_B, role: "user", active: true, org_id: ORG_B },
  ]);
});

describe("Intelligens", () => {
  it("starter tom med nul i alle kategorier", async () => {
    expect(await list()).toMatchObject({ items: [], counts: { skabelon: 0, erfaringstal: 0, regel: 0, standard: 0 } });
  });

  it("opretter poster med ejer og tæller pr. kategori; filtre ændrer ikke tællerne", async () => {
    const res = await api("/api/intelligence", USER_A, { method: "POST", body: { category: "skabelon", name: "  Tilbudsmail  ", area: "mail", content: "Kære {kunde}" } });
    expect(res.status).toBe(201);
    const { item } = (await res.json()) as { item: Item };
    expect(item).toMatchObject({ category: "skabelon", name: "Tilbudsmail", area: "mail", owner: "Mette Kontor", usageCount: 0, links: [], document: null });
    await create({ category: "standard", name: "AB 18", area: "jura" });

    const all = await list();
    expect(all.counts).toEqual({ skabelon: 1, erfaringstal: 0, regel: 0, standard: 1 });
    const filtered = await list("?category=standard");
    expect(filtered.items.map((i) => i.name)).toEqual(["AB 18"]);
    expect(filtered.counts).toEqual(all.counts);
    expect((await list("?category=skabelon&area=tilbud")).items).toEqual([]);
  });

  it("afviser manglende navn, ukendte kategorier og et område, der ikke passer til kategorien", async () => {
    const post = (body: unknown) => api("/api/intelligence", USER_A, { method: "POST", body });
    expect((await post({ category: "skabelon", name: " " })).status).toBe(400);
    expect((await post({ category: "dokument", name: "X" })).status).toBe(400);
    expect((await post({ category: "standard", name: "X", area: "mail" })).status).toBe(400);
    expect((await list()).items).toEqual([]);
  });

  it("en regel bygger på erfaringstal, og erfaringstallet viser reglen; ukendte links droppes", async () => {
    const { item: number } = await create({ category: "erfaringstal", name: "Timepris maler", area: "priser" });
    const { item: foreign } = await create({ category: "erfaringstal", name: "Hos B", area: "priser" }, USER_B);
    const { item: rule } = await create({ category: "regel", name: "Mindstepris", area: "tilbud", links: [number.id, foreign.id] });
    expect(rule.links).toEqual([{ id: number.id, name: "Timepris maler", category: "erfaringstal" }]);
    const back = (await list("?category=erfaringstal")).items.find((i) => i.id === number.id);
    expect(back?.linkedFrom).toEqual([{ id: rule.id, name: "Mindstepris", category: "regel" }]);
  });

  it("retter og sletter poster; skifter kategorien, fjernes et område, der ikke passer", async () => {
    const { item } = await create({ category: "skabelon", name: "Faktura", area: "fakturering" });
    const put = await api(`/api/intelligence/${item.id}`, USER_A, { method: "PUT", body: { category: "standard" } });
    expect(put.status).toBe(200);
    expect(((await put.json()) as { item: Item }).item).toMatchObject({ category: "standard", area: null, name: "Faktura" });
    expect((await api(`/api/intelligence/${item.id}`, USER_A, { method: "PUT", body: { area: "mail" } })).status).toBe(400);

    expect((await api(`/api/intelligence/${item.id}`, USER_A, { method: "DELETE" })).status).toBe(204);
    expect((await api(`/api/intelligence/${item.id}`, USER_A, { method: "DELETE" })).status).toBe(404);
    expect((await list()).items).toEqual([]);
  });

  it("kobler en uploadet fil til posten, men kun organisationens egne filer", async () => {
    const [doc, other] = fake.db.seed("construction.documents", [
      { org_id: ORG_A, file_name: "AB18.pdf", file_type: "application/pdf", file_size: 1, storage_path: "a" },
      { org_id: ORG_B, file_name: "B.pdf", file_type: "application/pdf", file_size: 1, storage_path: "b" },
    ]);
    const { item } = await create({ category: "standard", name: "AB 18", documentId: doc!.id });
    expect(item.document).toEqual({ id: doc!.id, fileName: "AB18.pdf" });
    expect((await api("/api/intelligence", USER_A, { method: "POST", body: { category: "standard", name: "Fremmed", documentId: other!.id } })).status).toBe(400);
  });

  it("holder organisationerne adskilt og kræver login", async () => {
    const { item } = await create({ category: "skabelon", name: "Kun A" });
    expect((await list("", USER_B)).items).toEqual([]);
    expect((await api(`/api/intelligence/${item.id}`, USER_B, { method: "PUT", body: { name: "Overtaget" } })).status).toBe(404);
    expect((await api(`/api/intelligence/${item.id}`, USER_B, { method: "DELETE" })).status).toBe(404);
    expect((await api("/api/intelligence", null)).status).toBe(401);
  });
});

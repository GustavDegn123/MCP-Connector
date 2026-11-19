import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import cookieParser from "cookie-parser";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";

// Forbrug-siden (GET /api/usage/me): brugerens eget forbrug i kroner mod planens budget og tilbud på starter, uden tokens, USD
// eller modeller. Token-endpointet pr. organisation er kun for platform admin. Og createQuote gemmer, hvem tilbuddet er til.

const fake = vi.hoisted(() => ({ db: null as unknown as FakeDatabase, rejectCreatedBy: false }));
vi.mock("../db/supabase.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/supabase.js")>()),
  supabase: () => fake.db.client(),
  // Uden migration 035 afviser PostgREST kolonnen created_by.
  constructionDb: () => {
    const client = fake.db.client("construction");
    if (!fake.rejectCreatedBy) return client;
    return {
      ...client,
      from: (table: string) => {
        const query = client.from(table);
        const insert = query.insert.bind(query);
        return Object.assign(query, {
          insert: (values: Record<string, unknown>) =>
            "created_by" in values
              ? { select: () => ({ single: async () => ({ data: null, error: { code: "PGRST204", message: "Could not find the 'created_by' column of 'quotes' in the schema cache" } }) }) }
              : insert(values),
        });
      },
    };
  },
}));

const { settingsRouter } = await import("../api/settings.js");
const { adminRouter } = await import("../api/admin.js");
const { createSessionToken } = await import("../auth/session.js");
const { clearUserBudgetCache } = await import("../services/user-budget.js");
const { createQuote } = await import("../db/quotes.js");

const STARTER = "00000000-0000-4000-8000-00000000000a";
const ABSALO = "00000000-0000-4000-8000-00000000000b";
const PROJECT = "00000000-0000-4000-8000-0000000000c1";
const ANNA = { id: "00000000-0000-4000-8000-0000000000a1", email: "anna@starter.dk" };
const ADMIN = "mester@starter.dk";
const DRIFT = "drift@absalo.dk";
const thisMonth = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1, 12)).toISOString();

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(settingsRouter);
  app.use(adminRouter);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  fake.db = new FakeDatabase();
  fake.rejectCreatedBy = false;
  clearUserBudgetCache();
  fake.db.seed("organizations", [
    { id: STARTER, name: "Firma", slug: "firma", plan: "starter", active: true, enabled_personal_connectors: [] },
    { id: ABSALO, name: "ABSALO", slug: "absalo", plan: "enterprise", active: true, enabled_personal_connectors: [] },
  ]);
  fake.db.seed("users", [
    { ...ANNA, role: "user", active: true, org_id: STARTER },
    { email: ADMIN, role: "org_admin", active: true, org_id: STARTER },
    { email: DRIFT, role: "platform_admin", active: true, org_id: ABSALO },
  ]);
});

const get = (path: string, user: string | null) => fetch(`${baseUrl}${path}`, { headers: user ? { cookie: `session=${createSessionToken(user)}` } : {} });

describe("GET /api/usage/me", () => {
  it("viser kroner mod starter-budgettet og brugerens tilbud, uden tokens, USD eller modeller", async () => {
    // Haiku 5.5: 2.000.000 output × $0.50 = $1 = 7 kr.
    fake.db.seed("ai_usage_logs", [
      { org_id: STARTER, user_id: ANNA.id, model: "claude-haiku-5-5", task_type: "chat", key_source: "platform", input_tokens: 0, output_tokens: 2_000_000, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd: 1, created_at: thisMonth },
    ]);
    fake.db.seed("construction.quotes", [
      { org_id: STARTER, created_by: ANNA.email, created_at: thisMonth },
      { org_id: STARTER, created_by: ANNA.email, created_at: thisMonth },
      { org_id: STARTER, created_by: ADMIN, created_at: thisMonth },
    ]);
    const res = await get("/api/usage/me", ANNA.email);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ plan: "starter", budget: { usedDkk: 7, limitDkk: 87 }, quotes: { used: 2, limit: 20 } });
    expect(JSON.stringify(body)).not.toMatch(/token|usd|model/i);
  });

  it("absalo har ingen grænser; anonyme afvises", async () => {
    expect(await (await get("/api/usage/me", DRIFT)).json()).toEqual({ plan: "enterprise", budget: { usedDkk: 0, limitDkk: null }, quotes: null });
    expect((await get("/api/usage/me", null)).status).toBe(401);
  });
});

describe("GET /api/admin/organizations/:id/usage (tokens og USD)", () => {
  it("er kun for platform admin", async () => {
    expect((await get(`/api/admin/organizations/${STARTER}/usage`, ADMIN)).status).toBe(403);
    expect((await get(`/api/admin/organizations/${STARTER}/usage`, DRIFT)).status).toBe(200);
  });
});

describe("PUT /api/admin/organizations/:id: AI-budget pr. organisation", () => {
  const put = (user: string, body: unknown) =>
    fetch(`${baseUrl}/api/admin/organizations/${STARTER}`, { method: "PUT", headers: { "content-type": "application/json", cookie: `session=${createSessionToken(user)}` }, body: JSON.stringify(body) });
  const row = () => fake.db.rows("organizations").find((o) => o.id === STARTER)!;

  it("platform admin overskriver og nulstiller budgettet; GET viser planens standard og overskrivningen", async () => {
    expect((await put(DRIFT, { monthlyBudgetDkk: 250 })).status).toBe(200);
    expect(row().monthly_budget_dkk).toBe(250);
    expect((await (await get(`/api/admin/organizations/${STARTER}`, DRIFT)).json()).budget).toEqual({ planDefaultDkk: 87, overrideDkk: 250 });
    expect((await put(DRIFT, { name: "Firma", monthlyBudgetDkk: null })).status).toBe(200);
    expect(row().monthly_budget_dkk).toBeNull();
  });

  it("afviser org admins og ugyldige beløb", async () => {
    expect((await put(ADMIN, { monthlyBudgetDkk: 250 })).status).toBe(403);
    expect((await put(DRIFT, { monthlyBudgetDkk: -1 })).status).toBe(400);
  });
});

describe("createQuote: created_by", () => {
  beforeEach(() => {
    fake.db.seed("construction.projects", [{ id: PROJECT, org_id: STARTER, title: "Sag" }]);
  });

  it("gemmer brugeren, tilbuddet er oprettet for", async () => {
    await createQuote(STARTER, { projectId: PROJECT, createdBy: ANNA.email });
    expect(fake.db.rows("construction.quotes")).toEqual([expect.objectContaining({ org_id: STARTER, created_by: ANNA.email })]);
  });

  it("opretter tilbuddet uden bruger, før migration 035 er kørt", async () => {
    fake.rejectCreatedBy = true;
    await createQuote(STARTER, { projectId: PROJECT, createdBy: ANNA.email });
    expect(fake.db.rows("construction.quotes")).toHaveLength(1);
    expect(fake.db.rows("construction.quotes")[0]!.created_by).toBeUndefined();
  });
});

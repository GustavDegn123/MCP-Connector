import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import cookieParser from "cookie-parser";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";

// Profil (GET/PUT /api/profile) og virksomhedsindstillinger (GET/PUT /api/settings): standardværdier, gemning, validering,
// rettigheder (kun administratorer ændrer virksomheden) og org-isolation. Databasen er in-memory.

const fake = vi.hoisted(() => ({ db: null as unknown as FakeDatabase }));
vi.mock("../db/supabase.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/supabase.js")>()),
  supabase: () => fake.db.client(),
  constructionDb: () => fake.db.client("construction"),
  syncDb: () => fake.db.client("sync"),
}));

vi.stubEnv("SESSION_SECRET", "test-secret");

const { profilePageRouter } = await import("../api/profile-page.js");
const { settingsPageRouter } = await import("../api/settings-page.js");
const { createSessionToken } = await import("../auth/session.js");

const ORG_A = "00000000-0000-0000-0000-00000000000a";
const ORG_B = "00000000-0000-0000-0000-00000000000b";
const ADMIN_A = "mester@firma-a.dk";
const USER_A = "kontor@firma-a.dk";
const USER_B = "kontor@firma-b.dk";
let ids: Record<string, string>;

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(profilePageRouter, settingsPageRouter);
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

beforeEach(() => {
  fake.db = new FakeDatabase();
  fake.db.seed("organizations", [
    { id: ORG_A, name: "Firma A", theme: { companyName: "Firma A ApS", companyCvr: "12345678", companyBank: "1234 5678" }, active: true },
    { id: ORG_B, name: "Firma B", theme: {}, active: true },
  ]);
  const rows = fake.db.seed("users", [
    { email: ADMIN_A, display_name: "Mester A", role: "org_admin", active: true, org_id: ORG_A, last_login_at: new Date().toISOString() },
    { email: USER_A, display_name: "Kontor A", role: "user", active: true, org_id: ORG_A },
    { email: USER_B, role: "user", active: true, org_id: ORG_B },
  ]);
  ids = { admin: rows[0]!.id as string, user: rows[1]!.id as string, userB: rows[2]!.id as string };
});

describe("GET/PUT /api/profile", () => {
  it("viser standardværdierne og kollegerne i organisationen", async () => {
    const res = await api("/api/profile", USER_A);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { profile: Record<string, unknown>; colleagues: { id: string; name: string }[] };
    expect(body.profile).toEqual({
      fullName: "Kontor A",
      email: USER_A,
      title: null,
      signature: null,
      language: "da",
      notifications: { inApp: true, email: true, push: false, teams: false },
      agentStatusFrequency: "daily",
      agentUpdates: {},
      awayMode: false,
      awayDelegateUserId: null,
    });
    expect(body.colleagues).toEqual([{ id: ids.admin, name: "Mester A", email: ADMIN_A }]);
    expect((await api("/api/profile", null)).status).toBe(401);
  });

  it("gemmer ændringer og fletter agentvalg", async () => {
    await api("/api/profile", USER_A, { method: "PUT", body: { agentUpdates: { sales: false } } });
    const res = await api("/api/profile", USER_A, {
      method: "PUT",
      body: { fullName: "  Mette Kontor ", title: "Projektleder", signature: "Med venlig hilsen\nMette", language: "en", notifications: { email: false }, agentStatusFrequency: "realtime", agentUpdates: { quotes: true }, awayMode: true, awayDelegateUserId: ids.admin },
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { profile: unknown }).profile).toMatchObject({
      fullName: "Mette Kontor",
      title: "Projektleder",
      language: "en",
      notifications: { inApp: true, email: false, push: false, teams: false },
      agentStatusFrequency: "realtime",
      agentUpdates: { sales: false, quotes: true },
      awayMode: true,
      awayDelegateUserId: ids.admin,
    });
  });

  it("afviser ugyldige værdier og en stedfortræder uden for organisationen eller en selv", async () => {
    const put = (body: unknown) => api("/api/profile", USER_A, { method: "PUT", body });
    expect((await put({ language: "de" })).status).toBe(400);
    expect((await put({ agentStatusFrequency: "weekly" })).status).toBe(400);
    expect((await put({ agentUpdates: { ukendt: true } })).status).toBe(400);
    expect((await put({ awayDelegateUserId: ids.userB })).status).toBe(400);
    expect((await put({ awayDelegateUserId: ids.user })).status).toBe(400);
  });
});

describe("GET/PUT /api/settings", () => {
  it("viser virksomheden fra temaet, standardindstillinger og brugerne med status", async () => {
    const res = await api("/api/settings", USER_A);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, any>;
    expect(body).toMatchObject({
      canEdit: false,
      company: { name: "Firma A ApS", cvr: "12345678", address: "", departments: [], logoUrl: null },
      language: "da",
      agents: { approvalLimit: 50_000, autonomy: "approval", defaultApproverId: null },
      security: { mfa: false, sso: false, retention10y: false },
    });
    expect(body.members.map((m: { email: string; status: string }) => [m.email, m.status])).toEqual([
      [ADMIN_A, "active"],
      [USER_A, "invited"],
    ]);
  });

  it("kun administratorer kan ændre; temaets øvrige felter bevares", async () => {
    expect((await api("/api/settings", USER_A, { method: "PUT", body: { language: "en" } })).status).toBe(403);
    const res = await api("/api/settings", ADMIN_A, {
      method: "PUT",
      body: { company: { name: "Firma A Byg", address: "Havnegade 1", departments: ["Renovering", "Nybyg", "Renovering"] }, agents: { approvalLimit: 75_000, defaultApproverId: ids.admin }, security: { mfa: true } },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      canEdit: true,
      company: { name: "Firma A Byg", cvr: "12345678", address: "Havnegade 1", departments: ["Renovering", "Nybyg"] },
      agents: { approvalLimit: 75_000, autonomy: "approval", defaultApproverId: ids.admin },
      security: { mfa: true, sso: false, retention10y: false },
    });
    const org = fake.db.rows("organizations").find((o) => o.id === ORG_A)!;
    expect(org.name).toBe("Firma A Byg");
    expect(org.theme).toMatchObject({ companyName: "Firma A Byg", companyBank: "1234 5678" });
  });

  it("afviser en standardgodkender uden for organisationen og holder organisationerne adskilt", async () => {
    expect((await api("/api/settings", ADMIN_A, { method: "PUT", body: { agents: { defaultApproverId: ids.userB } } })).status).toBe(400);
    await api("/api/settings", ADMIN_A, { method: "PUT", body: { language: "en" } });
    const b = (await (await api("/api/settings", USER_B)).json()) as { language: string; members: unknown[] };
    expect(b.language).toBe("da");
    expect(b.members).toHaveLength(1);
  });
});

import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import cookieParser from "cookie-parser";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";

// Integrationssiden (/api/integrations …): integrationerne fra config/connectors.ts med organisationens rigtige status (aktiv,
// når organisationen har slået systemet til og en aktiv bruger har forbundet det), seneste synkronisering og antal poster,
// badges, kategorier uden tomme, detaljer til "Administrér" og "Synkronisér nu". Kun egen organisation.

const fake = vi.hoisted(() => ({ db: null as unknown as FakeDatabase, connected: {} as Record<string, string[]>, mailboxes: [] as { orgId: string; userId: string }[] }));
vi.mock("../db/supabase.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/supabase.js")>()),
  supabase: () => fake.db.client(),
  constructionDb: () => fake.db.client("construction"),
  syncDb: () => fake.db.client("sync"),
  listOutlookMailboxes: async () => fake.mailboxes,
}));
vi.mock("../db/users.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/users.js")>()),
  getConnectorStatus: async (emails: string[]) =>
    new Map(
      emails.map((e) => {
        const on = (c: string) => (fake.connected[e] ?? []).includes(c);
        return [
          e,
          {
            outlook: on("outlook"),
            slack: { connected: on("slack"), teamName: null },
            google: { connected: on("google") },
            economic: { connected: on("economic"), companyName: on("economic") ? "Firma A ApS" : null },
            dinero: { connected: on("dinero"), organizationName: null },
            eregnskab: { connected: false, companyName: null, demo: false },
            ordrestyring: { connected: on("ordrestyring"), companyName: "Firma A", demo: true },
            minuba: { connected: false, companyName: null, demo: false },
            sql: { personal: on("sql"), shared: false, sharedName: null },
          },
        ];
      }),
    ),
}));

vi.stubEnv("SESSION_SECRET", "test-secret");

const { integrationsPageRouter } = await import("../api/integrations-page.js");
const { createSessionToken } = await import("../auth/session.js");
const { CONNECTOR_DEFINITIONS } = await import("../config/connectors.js");

const ORG_A = "00000000-0000-0000-0000-00000000000a";
const ORG_B = "00000000-0000-0000-0000-00000000000b";
const USER_A = "kontor@firma-a.dk";
const USER_B = "kontor@firma-b.dk";
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(integrationsPageRouter);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => resolve());
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

function api(path: string, user: string | null, method = "GET") {
  return fetch(`${baseUrl}${path}`, { method, headers: user ? { cookie: `session=${createSessionToken(user)}` } : {} });
}

type Connector = { id: string; status: string; badge: string | null; lastSync: string | null; recordCount: number | null; canConnect: boolean; unavailableReason: string | null; account: string | null; liveRead: boolean };
type Page = { categories: { slug: string; name: string; connectors: Connector[] }[]; summary: Record<string, number> };
const all = (page: Page) => Object.fromEntries(page.categories.flatMap((c) => c.connectors).map((c) => [c.id, c]));

beforeEach(() => {
  fake.db = new FakeDatabase();
  fake.connected = {};
  fake.mailboxes = [];
  fake.db.seed("organizations", [
    { id: ORG_A, name: "Firma A", theme: {}, active: true, enabled_personal_connectors: ["outlook", "economic", "ordrestyring", "google"] },
    { id: ORG_B, name: "Firma B", theme: {}, active: true, enabled_personal_connectors: ["outlook", "economic", "dinero"] },
  ]);
  fake.db.seed("users", [
    { email: USER_A, role: "user", active: true, org_id: ORG_A },
    { email: USER_B, role: "user", active: true, org_id: ORG_B },
  ]);
});

describe("GET /api/integrations", () => {
  it("viser kun integrationer, organisationen har slået til (plus BBR og SQL), i kategorier med badges og en opsummering", async () => {
    const res = await api("/api/integrations", USER_A);
    expect(res.status).toBe(200);
    const page = (await res.json()) as Page;
    const by = all(page);
    // Firma A har outlook, economic, ordrestyring og google slået til.
    expect(Object.keys(by).sort()).toEqual(["bbr", "calendar", "economic", "gmail", "google-drive", "onedrive", "ordrestyring", "outlook", "sharepoint", "sql"]);
    expect(page.categories.every((c) => c.connectors.length > 0)).toBe(true);
    // BBR er offentligt og altid aktivt; resten er planlagt. Forslag uden implementering vises ikke.
    expect(page.summary).toEqual({ total: 10, active: 1, planned: 9, suggested: 0 });
    expect(by.bbr).toMatchObject({ status: "active", badge: null });
    expect(by.economic).toMatchObject({ status: "inactive", badge: "planlagt", canConnect: true, unavailableReason: null, lastSync: null, recordCount: null });
    // Dinero er ikke slået til for Firma A og findes slet ikke på siden; heller ikke forslag som Billy.
    expect(by.dinero).toBeUndefined();
    expect(by.billy).toBeUndefined();
    expect(Object.values(by).some((c) => c.unavailableReason)).toBe(false);
    // Firma B har dinero slået til, men ikke ordrestyring.
    const other = all((await (await api("/api/integrations", USER_B)).json()) as Page);
    expect(other.dinero).toBeDefined();
    expect(other.ordrestyring).toBeUndefined();
    expect((await api("/api/integrations", null)).status).toBe(401);
  });

  it("skjuler en integration, når organisationen slår den fra", async () => {
    fake.db.rows("organizations").find((o) => o.id === ORG_A)!.enabled_personal_connectors = ["economic"];
    const by = all((await (await api("/api/integrations", USER_A)).json()) as Page);
    expect(Object.keys(by).sort()).toEqual(["bbr", "economic", "sql"]);
  });

  it("viser forbundne systemer som aktive med seneste synkronisering og poster, kun for egen organisation", async () => {
    fake.connected = { [USER_A]: ["economic", "outlook", "ordrestyring"], [USER_B]: ["dinero"] };
    fake.db.seed("sync.sync_jobs", [
      { org_id: ORG_A, connector: "economic", entity: "invoices", status: "completed", records_synced: 2, started_at: ago(15), completed_at: ago(14), created_at: ago(15) },
      { org_id: ORG_A, connector: "outlook", entity: "inbox-scan", status: "completed", records_synced: 3, started_at: ago(3), completed_at: ago(2), created_at: ago(3) },
      { org_id: ORG_B, connector: "economic", entity: "invoices", status: "completed", records_synced: 9, created_at: ago(1), completed_at: ago(1) },
    ]);
    fake.db.seed("sync.invoices", [
      { org_id: ORG_A, source: "economic", external_id: "1" },
      { org_id: ORG_A, source: "economic", external_id: "2" },
      { org_id: ORG_A, source: "dinero", external_id: "3" },
      { org_id: ORG_B, source: "economic", external_id: "4" },
    ]);
    fake.db.seed("sync.contacts", [{ org_id: ORG_A, source: "economic", external_id: "c1", name: "Kunde" }]);
    fake.db.seed("inbox_items", [
      { org_id: ORG_A, outlook_message_id: "m1", classification: "lead" },
      { org_id: ORG_B, outlook_message_id: "m2", classification: "lead" },
    ]);

    const page = (await (await api("/api/integrations", USER_A)).json()) as Page;
    const by = all(page);
    expect(by.economic).toMatchObject({ status: "active", badge: null, lastSync: expect.any(String), recordCount: 3, account: "Firma A ApS" });
    expect(by.outlook).toMatchObject({ status: "active", recordCount: 1, liveRead: false });
    // Microsoft 365 giver også OneDrive, SharePoint og kalenderen; de læses direkte.
    expect(by.sharepoint).toMatchObject({ status: "active", recordCount: null, liveRead: true });
    expect(by.calendar.status).toBe("active");
    expect(by.ordrestyring).toMatchObject({ status: "active", account: "Firma A · demo" });
    // Dinero er kun forbundet i en anden organisation og ikke slået til for Firma A.
    expect(by.dinero).toBeUndefined();
    expect(page.summary.active).toBe(7);
  });
});

describe("GET /api/integrations/:id", () => {
  it("giver detaljer med hvem der har forbundet, og synkroniseringshistorik", async () => {
    fake.connected = { [USER_A]: ["economic"] };
    fake.db.seed("sync.sync_jobs", [
      { org_id: ORG_A, connector: "economic", entity: "contacts", status: "failed", records_synced: 0, error: "401", created_at: ago(5), started_at: ago(5) },
      { org_id: ORG_A, connector: "economic", entity: "invoices", status: "completed", records_synced: 40, created_at: ago(30), started_at: ago(30), completed_at: ago(29) },
      { org_id: ORG_B, connector: "economic", entity: "invoices", status: "completed", records_synced: 1, created_at: ago(1) },
    ]);
    const res = await api("/api/integrations/economic", USER_A);
    expect(res.status).toBe(200);
    const detail = await res.json();
    expect(detail).toMatchObject({ id: "economic", connectedBy: [USER_A], usedByNames: ["Faktureringsagenten", "Finansagenten", "Datasynkronisering"], lastSyncFailed: true });
    expect(detail.history.map((h: { entity: string; status: string }) => [h.entity, h.status])).toEqual([
      ["contacts", "failed"],
      ["invoices", "completed"],
    ]);
    expect((await api("/api/integrations/ukendt", USER_A)).status).toBe(404);
    // Ikke slået til for Firma A: findes ikke, heller ikke i detaljerne.
    expect((await api("/api/integrations/dinero", USER_A)).status).toBe(404);
  });
});

describe("POST /api/integrations/:id/sync", () => {
  it("synkroniserer kun systemer, der synkroniseres, og siger, når de ikke er forbundet", async () => {
    expect((await api("/api/integrations/sharepoint/sync", USER_A, "POST")).status).toBe(409);
    const economic = await api("/api/integrations/economic/sync", USER_A, "POST");
    expect(economic.status).toBe(400);
    expect((await economic.json()).error).toBe("Forbind e-conomic, før der er noget at synkronisere.");
    expect((await api("/api/integrations/outlook/sync", USER_A, "POST")).status).toBe(400);
    expect((await api("/api/integrations/ukendt/sync", USER_A, "POST")).status).toBe(404);
    expect((await api("/api/integrations/dinero/sync", USER_A, "POST")).status).toBe(404);
  });
});

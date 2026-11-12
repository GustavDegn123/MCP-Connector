import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";

// Locks og rate limits i databasen (db/locks.ts), og at sync- og salgsagent-jobbene respekterer locks fra andre maskiner.
// Den in-memory database efterligner SQL-funktionerne fra supabase/028_distributed_locks.sql.

const fake = vi.hoisted(() => ({ db: null as unknown as FakeDatabase, mailboxes: [] as { orgId: string; userId: string }[] }));

vi.mock("../db/supabase.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/supabase.js")>()),
  supabase: () => fake.db.client(),
  constructionDb: () => fake.db.client("construction"),
  syncDb: () => fake.db.client("sync"),
  listOutlookMailboxes: async () => fake.mailboxes,
  // Ingen organisationer med regnskabsforbindelse: sync-testene handler kun om locken og må ikke kalde Dinero/e-conomic.
  listOrgIdsWithConnection: async () => [],
}));

const { acquireLock, activeLocks, takeRateLimitSlot, withLock } = await import("../db/locks.js");
const { isSyncRunning, syncAllOrganizations, syncOrganizationNow } = await import("../jobs/sync-all.js");
const { scanAllInboxes, scanOrganizationNow } = await import("../jobs/inbox-scan.js");
const { agentModel, DEFAULT_MODEL } = await import("../jobs/agent-common.js");

// En lock holdt af en anden maskine.
function seedForeignLock(key: string, scope: string | null = null, expiresInMs = 60_000) {
  fake.db.rows("distributed_locks").push({ key, holder: "anden-maskine:1:x", scope, acquired_at: new Date().toISOString(), expires_at: new Date(Date.now() + expiresInMs).toISOString() });
}

beforeEach(() => {
  fake.db = new FakeDatabase();
  fake.mailboxes = [];
});

afterEach(() => vi.useRealTimers());

describe("acquireLock", () => {
  it("giver kun locken til én ad gangen og frigiver den igen", async () => {
    const first = await acquireLock("job");
    expect(first).not.toBeNull();
    expect(await acquireLock("job")).toBeNull();
    await first!.release();
    const second = await acquireLock("job");
    expect(second).not.toBeNull();
    await second!.release();
    expect(fake.db.rows("distributed_locks")).toHaveLength(0);
  });

  it("overtager en udløbet lock (maskinen døde)", async () => {
    seedForeignLock("job", null, -1000);
    const lock = await acquireLock("job");
    expect(lock).not.toBeNull();
    await lock!.release();
  });

  it("frigiver ikke en andens lock", async () => {
    const mine = await acquireLock("job");
    // Min lock udløber, og en anden maskine tager den.
    fake.db.rows("distributed_locks")[0]!.expires_at = new Date(Date.now() - 1).toISOString();
    const theirs = await acquireLock("job");
    await mine!.release();
    expect(await activeLocks("job")).toHaveLength(1);
    await theirs!.release();
  });

  it("fornyer locken, mens jobbet kører", async () => {
    vi.useFakeTimers();
    const lock = await acquireLock("job", { ttlMs: 3000 });
    const before = Date.parse(fake.db.rows("distributed_locks")[0]!.expires_at as string);
    await vi.advanceTimersByTimeAsync(1000);
    expect(Date.parse(fake.db.rows("distributed_locks")[0]!.expires_at as string)).toBeGreaterThan(before);
    expect(lock!.lost).toBe(false);
    await lock!.release();
  });

  it("withLock returnerer null uden at køre fn, når locken er optaget", async () => {
    seedForeignLock("job");
    const fn = vi.fn(async () => 1);
    expect(await withLock("job", fn)).toBeNull();
    expect(fn).not.toHaveBeenCalled();
  });

  it("kaster, når databasen ikke svarer, så jobbet ikke kører uden lock", async () => {
    fake.db.rpcHandlers = {};
    await expect(acquireLock("job")).rejects.toThrow(/try_acquire_lock/);
  });
});

describe("takeRateLimitSlot", () => {
  it("tillader limit kald pr. vindue og returnerer ventetiden derefter", async () => {
    for (let i = 0; i < 3; i++) expect(await takeRateLimitSlot("economic:a", 3, 10_000)).toBe(0);
    const wait = await takeRateLimitSlot("economic:a", 3, 10_000);
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(10_000);
    // Andre aftaler har deres egen grænse.
    expect(await takeRateLimitSlot("economic:b", 3, 10_000)).toBe(0);
  });
});

describe("sync-lock (jobs/sync-all.ts)", () => {
  it("springer kørslen over, når en anden maskine synkroniserer", async () => {
    seedForeignLock("accounting-sync");
    expect(await syncAllOrganizations("scheduler")).toBeNull();
    expect(await syncOrganizationNow("org-1")).toBeNull();
  });

  it("isSyncRunning viser kun organisationens egen manuelle kørsel eller en kørsel af alle", async () => {
    expect(await isSyncRunning("org-1")).toBe(false);
    seedForeignLock("accounting-sync", "org-2");
    expect(await isSyncRunning("org-1")).toBe(false);
    expect(await isSyncRunning("org-2")).toBe(true);
    expect(await isSyncRunning()).toBe(true);
    fake.db.rows("distributed_locks")[0]!.scope = null;
    expect(await isSyncRunning("org-1")).toBe(true);
  });

  it("frigiver locken efter kørslen", async () => {
    expect(await syncAllOrganizations("scheduler")).toEqual([]);
    expect(await isSyncRunning()).toBe(false);
  });
});

describe("salgsagent-locks (jobs/inbox-scan.ts)", () => {
  it("kørslen af alle springes over, mens en organisation køres manuelt et andet sted", async () => {
    seedForeignLock("sales-agent:org:org-1", "org-1");
    expect(await scanAllInboxes()).toBeNull();
  });

  it("manuel kørsel springes over, mens alle køres et andet sted, og når organisationen allerede køres", async () => {
    seedForeignLock("sales-agent:all");
    await expect(scanOrganizationNow("org-1")).resolves.toBeNull();
    fake.db.rows("distributed_locks").length = 0;
    seedForeignLock("sales-agent:org:org-1", "org-1");
    await expect(scanOrganizationNow("org-1")).resolves.toBeNull();
  });

  it("manuelle kørsler for forskellige organisationer blokerer ikke hinanden", async () => {
    seedForeignLock("sales-agent:org:org-2", "org-2");
    // Ingen postkasser: kørslen når forbi locken og fejler på den manglende Outlook-forbindelse.
    await expect(scanOrganizationNow("org-1")).rejects.toThrow(/Outlook/);
    expect(await activeLocks("sales-agent:org:org-1")).toHaveLength(0);
  });

  it("frigiver locken efter kørslen", async () => {
    expect(await scanAllInboxes()).toMatchObject({ orgs: 0 });
    expect(await activeLocks("sales-agent:")).toHaveLength(0);
  });
});

describe("agentModel (jobs/agent-common.ts)", () => {
  it("bruger organisationens model fra AI-konfigurationen", async () => {
    fake.db.seed("organizations", [{ id: "org-sonnet", ai_config: { model: "claude-sonnet-5" } }]);
    expect(await agentModel("org-sonnet")).toBe("claude-sonnet-5");
  });

  it("falder tilbage til standardmodellen uden model, ved ukendt model og uden organisation", async () => {
    fake.db.seed("organizations", [
      { id: "org-tom", ai_config: { maxTokens: 2048 } },
      { id: "org-ukendt", ai_config: { model: "gpt-4" } },
    ]);
    expect(DEFAULT_MODEL).toBe("claude-haiku-4-5-20251001");
    expect(await agentModel("org-tom")).toBe(DEFAULT_MODEL);
    expect(await agentModel("org-ukendt")).toBe(DEFAULT_MODEL);
    expect(await agentModel("org-findes-ikke")).toBe(DEFAULT_MODEL);
  });
});

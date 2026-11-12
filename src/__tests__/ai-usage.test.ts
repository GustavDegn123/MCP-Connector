import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import cookieParser from "cookie-parser";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";

// Token-tracking i ai_usage_logs: prisberegning, logning efter hvert Anthropic-kald (agent, chat, titler), at en logfejl aldrig
// vælter kaldet, og at GET /api/admin/ai-usage kun er for platform admins – ikke org admins.

const fake = vi.hoisted(() => ({
  db: null as unknown as FakeDatabase,
  failInsert: false,
  response: null as unknown as { model: string; usage: Record<string, number>; stop_reason: string; content: unknown[] },
}));

vi.mock("../db/supabase.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/supabase.js")>()),
  supabase: () => {
    const client = fake.db.client();
    // Simulerer en databasefejl ved indsættelse i ai_usage_logs.
    return fake.failInsert ? { ...client, from: (t: string) => (t === "ai_usage_logs" ? { insert: async () => { throw new Error("db nede"); } } : client.from(t)) } : client;
  },
}));

const claude = {
  messages: {
    create: async () => fake.response,
    stream: () => ({ on: () => undefined, finalMessage: async () => fake.response }),
  },
};
vi.mock("../lib/anthropic.js", () => ({ anthropic: () => claude, anthropicForKey: () => claude }));

vi.stubEnv("SESSION_SECRET", "test-secret");
vi.stubEnv("SQL_ENCRYPTION_KEY", "test-nøgle");

const { costUsd, logAiUsage } = await import("../services/index.js");
const { askForJson } = await import("../jobs/agent-common.js");
const { generateTitle, streamConversation } = await import("../api/chat-tools.js");
const { adminRouter } = await import("../api/admin.js");
const { createSessionToken } = await import("../auth/session.js");
const { setAiConfig } = await import("../db/organizations.js");

const ORG_A = "00000000-0000-4000-8000-00000000000a";
const ORG_B = "00000000-0000-4000-8000-00000000000b";
const PLATFORM_ADMIN = "drift@platform.dk";
const ORG_ADMIN = "mester@firma-a.dk";
const USER = "kontor@firma-a.dk";

const usage = (input: number, output: number, cacheRead = 0, cacheCreation = 0) => ({
  input_tokens: input,
  output_tokens: output,
  cache_read_input_tokens: cacheRead,
  cache_creation_input_tokens: cacheCreation,
});

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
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
  fake.failInsert = false;
  fake.response = { model: "claude-haiku-4-5-20251001", usage: usage(1000, 200), stop_reason: "end_turn", content: [{ type: "text", text: '{"ok": true}' }] };
  fake.db.seed("organizations", [
    { id: ORG_A, name: "Firma A", active: true, enabled_personal_connectors: [] },
    { id: ORG_B, name: "Firma B", active: true, enabled_personal_connectors: [] },
  ]);
  fake.db.seed("users", [
    { email: PLATFORM_ADMIN, role: "platform_admin", active: true, org_id: null },
    { email: ORG_ADMIN, role: "org_admin", active: true, org_id: ORG_A },
    { email: USER, role: "user", active: true, org_id: ORG_A },
  ]);
});

const logs = () => fake.db.rows("ai_usage_logs");
// Logningen sker i baggrunden (void); giv den et par ticks.
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

describe("costUsd", () => {
  it("bruger listepriserne pr. million tokens", () => {
    const tokens = { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 0, cacheCreationTokens: 0 };
    expect(costUsd("claude-haiku-4-5", tokens)).toBe(6);
    expect(costUsd("claude-sonnet-5-5", tokens)).toBe(12);
    expect(costUsd("claude-opus-5-5", tokens)).toBe(24);
  });

  it("finder prisen for daterede snapshots og prissætter cache-læsning og -skrivning", () => {
    expect(costUsd("claude-haiku-4-5-20251001", { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, cacheCreationTokens: 0 })).toBe(0.002);
    // 10.000 cache-læste (0,1×) + 1.000 cache-skrevne (1,25×) tokens på Sonnet ($2/MTok input).
    expect(costUsd("claude-sonnet-5-5", { inputTokens: 0, outputTokens: 0, cacheReadTokens: 10_000, cacheCreationTokens: 1000 })).toBe(0.0045);
  });

  it("giver null for en ukendt model", () => {
    expect(costUsd("claude-ukendt-1", { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0 })).toBeNull();
  });
});

describe("logAiUsage", () => {
  it("gemmer en række med opgave, model, tokens, pris, varighed, nøglekilde og brugerens id", async () => {
    await logAiUsage({ orgId: ORG_A, userEmail: USER, task: "chat", keySource: "org", response: { model: "claude-haiku-4-5", usage: usage(500, 100, 2000, 300) } as never, durationMs: 812.4 });
    const userId = fake.db.rows("users").find((u) => u.email === USER)!.id;
    expect(logs()).toEqual([
      expect.objectContaining({
        org_id: ORG_A,
        user_id: userId,
        task_type: "chat",
        model: "claude-haiku-4-5",
        input_tokens: 500,
        output_tokens: 100,
        cache_read_tokens: 2000,
        cache_creation_tokens: 300,
        cost_usd: 0.001575,
        duration_ms: 812,
        key_source: "org",
      }),
    ]);
  });

  it("baggrundsjobs logges uden bruger, og kald uden organisation springes over", async () => {
    await logAiUsage({ orgId: ORG_A, userEmail: null, task: "classification", keySource: "platform", response: fake.response as never });
    await logAiUsage({ orgId: null, userEmail: PLATFORM_ADMIN, task: "chat", keySource: "platform", response: fake.response as never });
    expect(logs()).toEqual([expect.objectContaining({ user_id: null, task_type: "classification", key_source: "platform" })]);
  });

  it("kaster aldrig, heller ikke når databasen fejler", async () => {
    fake.failInsert = true;
    await expect(logAiUsage({ orgId: ORG_A, userEmail: null, task: "chat", keySource: "platform", response: fake.response as never })).resolves.toBeUndefined();
  });
});

describe("alle Anthropic-kald logges", () => {
  it("agentens kald (askForJson) med opgavetype og nøglekilde, uden bruger", async () => {
    expect(await askForJson("classification", "prompt", 200, { orgId: ORG_A, userId: USER })).toEqual({ ok: true });
    await settle();
    expect(logs()).toEqual([expect.objectContaining({ org_id: ORG_A, user_id: null, task_type: "classification", key_source: "platform", input_tokens: 1000, output_tokens: 200, cost_usd: 0.002 })]);
    expect(logs()[0]!.duration_ms).toEqual(expect.any(Number));
  });

  it("Sonnet-opgaver på organisationens egen nøgle logges som key_source org", async () => {
    await setAiConfig(ORG_B, { apiKey: "sk-ant-api03-firmabsegennoegle" });
    fake.response = { ...fake.response, model: "claude-sonnet-5-5" };
    await askForJson("email_draft", "prompt", 1200, { orgId: ORG_B, userId: USER });
    await settle();
    expect(logs()).toEqual([expect.objectContaining({ org_id: ORG_B, task_type: "email_draft", model: "claude-sonnet-5-5", key_source: "org" })]);
  });

  it("agentens kald returnerer normalt, selvom logningen fejler", async () => {
    fake.failInsert = true;
    expect(await askForJson("classification", "prompt", 200, { orgId: ORG_A, userId: USER })).toEqual({ ok: true });
  });

  it("chatten logger hver runde med brugeren", async () => {
    fake.response = { ...fake.response, usage: usage(300, 50, 20_000, 0), content: [{ type: "text", text: "Hej" }] };
    const sent: unknown[] = [];
    const settings = { client: claude as never, tools: [], model: "claude-haiku-4-5", params: {}, keySource: "platform" as const, maxTokens: 1000, orgPrompt: "", orgId: ORG_A };
    await streamConversation((e) => void sent.push(e), { userId: USER, accessToken: async () => "t", channel: "chat" }, [{ role: "user", content: "Hej" }], new AbortController().signal, settings);
    await settle();
    expect(logs()).toEqual([expect.objectContaining({ task_type: "chat", org_id: ORG_A, user_id: expect.any(String), cache_read_tokens: 20_000, key_source: "platform" })]);
  });

  it("samtaletitler logges som title_generation på platformens nøgle", async () => {
    fake.response = { ...fake.response, content: [{ type: "text", text: "Tilbud på tag" }] };
    expect(await generateTitle("Hvad koster et nyt tag?", "Det kommer an på…", { userEmail: USER, orgId: ORG_A })).toBe("Tilbud på tag");
    await settle();
    expect(logs()).toEqual([expect.objectContaining({ task_type: "title_generation", key_source: "platform", org_id: ORG_A })]);
  });
});

describe("GET /api/admin/ai-usage", () => {
  const get = (user: string | null, query = "") =>
    fetch(`${baseUrl}/api/admin/ai-usage${query}`, { headers: user ? { cookie: `session=${createSessionToken(user)}` } : {} });

  beforeEach(() => {
    const now = new Date();
    const thisMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 12)).toISOString();
    const lastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15, 12)).toISOString();
    const row = (org_id: string, task_type: string, cost_usd: string, created_at: string, key_source = "platform") => ({
      org_id, task_type, model: "claude-haiku-4-5", input_tokens: 100, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd, key_source, created_at,
    });
    fake.db.seed("ai_usage_logs", [
      row(ORG_A, "chat", "0.010000", thisMonth),
      row(ORG_A, "chat", "0.020000", thisMonth),
      row(ORG_A, "email_draft", "0.100000", thisMonth, "org"),
      row(ORG_A, "chat", "0.050000", lastMonth),
      row(ORG_B, "classification", "0.001000", thisMonth),
    ]);
  });

  it("giver platform admins forbrug pr. org pr. måned, pr. opgavetype og pr. dag", async () => {
    const res = await get(PLATFORM_ADMIN);
    expect(res.status).toBe(200);
    const body = await res.json();
    const [previous, current] = body.months;
    expect(body.monthly).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ orgId: ORG_A, month: current, calls: 3, totalTokens: 330, costUsd: 0.13, platformKeyCostUsd: 0.03 }),
        expect.objectContaining({ orgId: ORG_A, month: previous, calls: 1, costUsd: 0.05 }),
        expect.objectContaining({ orgId: ORG_B, month: current, costUsd: 0.001 }),
      ]),
    );
    expect(body.byTask.filter((t: { orgId: string; month: string }) => t.orgId === ORG_A && t.month === current)).toEqual([
      expect.objectContaining({ taskType: "email_draft", costUsd: 0.1, calls: 1 }),
      expect.objectContaining({ taskType: "chat", costUsd: 0.03, calls: 2 }),
    ]);
    expect(body.daily).toEqual(expect.arrayContaining([expect.objectContaining({ orgId: ORG_A, date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) })]));
    expect(body.organizations).toEqual(expect.arrayContaining([{ id: ORG_A, name: "Firma A", active: true }]));
  });

  it("afviser org admins, almindelige brugere og anonyme", async () => {
    expect((await get(ORG_ADMIN)).status).toBe(403);
    expect((await get(USER)).status).toBe(403);
    expect((await get(null)).status).toBe(401);
  });

  it("validerer antal måneder", async () => {
    expect((await get(PLATFORM_ADMIN, "?months=13")).status).toBe(400);
    expect((await get(PLATFORM_ADMIN, "?months=1")).status).toBe(200);
  });
});

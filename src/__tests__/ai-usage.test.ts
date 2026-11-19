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
    // 10.000 cache-læste ($0.10/MTok på Sonnet 5.5, 0,05× input) + 1.000 cache-skrevne (1,25× af $2/MTok) tokens.
    expect(costUsd("claude-sonnet-5-5", { inputTokens: 0, outputTokens: 0, cacheReadTokens: 10_000, cacheCreationTokens: 1000 })).toBe(0.0035);
    // Haiku 5.5: $0.10 input, $0.50 output, $0.01 cache-læsning pr. MTok (10× billigere end Haiku 4.5 på input).
    expect(costUsd("claude-haiku-5-5", { inputTokens: 1_000_000, outputTokens: 200_000, cacheReadTokens: 0, cacheCreationTokens: 0 })).toBe(0.2);
    expect(costUsd("claude-haiku-5-5", { inputTokens: 2000, outputTokens: 500, cacheReadTokens: 30_000, cacheCreationTokens: 0 })).toBe(0.00075);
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
  it("agentens kald (askForJson) med opgavetype og nøglekilde, på postkassens ejer", async () => {
    expect(await askForJson("classification", "prompt", 200, { orgId: ORG_A, userId: USER })).toEqual({ ok: true });
    await settle();
    expect(logs()).toEqual([expect.objectContaining({ org_id: ORG_A, user_id: expect.any(String), task_type: "classification", key_source: "platform", input_tokens: 1000, output_tokens: 200, cost_usd: 0.002 })]);
    expect(logs()[0]!.duration_ms).toEqual(expect.any(Number));
  });

  it("Sonnet-opgaver kører også på platformens nøgle, selvom organisationen har gemt sin egen", async () => {
    await setAiConfig(ORG_B, { apiKey: "sk-ant-api03-firmabsegennoegle" });
    fake.response = { ...fake.response, model: "claude-sonnet-5-5" };
    await askForJson("email_draft", "prompt", 1200, { orgId: ORG_B, userId: USER });
    await settle();
    expect(logs()).toEqual([expect.objectContaining({ org_id: ORG_B, task_type: "email_draft", model: "claude-sonnet-5-5", key_source: "platform" })]);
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

  it("systemprompten: emnebegrænsningen først, så organisationens instruktioner, så standard-promptet", async () => {
    fake.response = { ...fake.response, content: [{ type: "text", text: "Hej" }] };
    let request: { system: { text: string }[] } | undefined;
    const client = { messages: { stream: (params: typeof request) => ((request = params), claude.messages.stream()) } };
    const settings = { client: client as never, tools: [], model: "claude-haiku-5-5", params: {}, keySource: "platform" as const, maxTokens: 1000, orgPrompt: "Svar altid kort.", orgId: ORG_A };
    await streamConversation(() => undefined, { userId: USER, accessToken: async () => "t", channel: "chat" }, [{ role: "user", content: "Hej" }], new AbortController().signal, settings);
    const text = request!.system[0]!.text;
    expect(text.startsWith("Du er Absalo, en AI-assistent specialiseret i den danske bygge- og håndværkerbranche.")).toBe(true);
    const org = text.indexOf("Svar altid kort.");
    expect(org).toBeGreaterThan(text.indexOf("Stil mig gerne et spørgsmål om din forretning"));
    expect(org).toBeLessThan(text.indexOf("Du er en AI-assistent for håndværkervirksomheder."));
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

describe("GET /api/admin/ai-usage med filtre", () => {
  const get = (user: string | null, query: string) =>
    fetch(`${baseUrl}/api/admin/ai-usage?${query}`, { headers: user ? { cookie: `session=${createSessionToken(user)}` } : {} });
  const userId = (email: string) => fake.db.rows("users").find((u) => u.email === email)!.id as string;

  beforeEach(() => {
    const row = (org_id: string, user_id: string | null, model: string, task_type: string, cost_usd: string, created_at: string) => ({
      org_id, user_id, model, task_type, input_tokens: 100, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0, cost_usd, key_source: "platform", created_at,
    });
    fake.db.seed("ai_usage_logs", [
      // September (forrige måned i forhold til oktober).
      row(ORG_A, userId(USER), "claude-haiku-4-5", "chat", "0.040000", "2026-09-20T10:00:00Z"),
      // Oktober.
      row(ORG_A, userId(USER), "claude-haiku-4-5", "chat", "0.010000", "2026-10-02T08:00:00Z"),
      row(ORG_A, userId(USER), "claude-haiku-4-5", "chat", "0.020000", "2026-10-20T09:30:00Z"),
      row(ORG_A, userId(ORG_ADMIN), "claude-haiku-4-5-20251001", "title_generation", "0.001000", "2026-10-05T12:00:00Z"),
      row(ORG_A, null, "claude-sonnet-5-5", "email_draft", "0.300000", "2026-10-10T06:00:00Z"),
      row(ORG_B, null, "claude-haiku-4-5", "classification", "0.005000", "2026-10-11T06:00:00Z"),
      // November.
      row(ORG_B, null, "claude-haiku-4-5", "classification", "0.007000", "2026-11-01T06:00:00Z"),
    ]);
  });

  it("from/to vælger perioden; en hel måned sammenlignes med måneden før", async () => {
    const body = await (await get(PLATFORM_ADMIN, "from=2026-10-01&to=2026-10-31")).json();
    expect(body).toMatchObject({ start: "2026-10-01T00:00:00.000Z", end: "2026-11-01T00:00:00.000Z", months: ["2026-10"] });
    expect(body.previous).toMatchObject({ start: "2026-09-01T00:00:00.000Z", end: "2026-10-01T00:00:00.000Z", byOrg: [expect.objectContaining({ orgId: ORG_A, costUsd: 0.04, calls: 1 })] });
    expect(body.monthly).toEqual(
      expect.arrayContaining([expect.objectContaining({ orgId: ORG_A, costUsd: 0.331, calls: 4 }), expect.objectContaining({ orgId: ORG_B, costUsd: 0.005 })]),
    );
    expect(body.monthly).toHaveLength(2);
  });

  it("en egen periode sammenlignes med en lige så lang periode lige før", async () => {
    const body = await (await get(PLATFORM_ADMIN, "from=2026-10-10&to=2026-10-20")).json();
    expect(body.previous).toMatchObject({ start: "2026-09-29T00:00:00.000Z", end: "2026-10-10T00:00:00.000Z" });
    expect(body.previous.byOrg).toEqual([expect.objectContaining({ orgId: ORG_A, costUsd: 0.011, calls: 2 })]);
  });

  it("forbrug pr. model, alle brugte modeller og alle måneder med data", async () => {
    const body = await (await get(PLATFORM_ADMIN, "from=2026-10-01&to=2026-10-31")).json();
    expect(body.byModel.map((m: { model: string; costUsd: number }) => [m.model, m.costUsd])).toEqual([
      ["claude-sonnet-5-5", 0.3],
      ["claude-haiku-4-5", 0.035],
      ["claude-haiku-4-5-20251001", 0.001],
    ]);
    expect(body.availableModels).toEqual(["claude-haiku-4-5", "claude-haiku-4-5-20251001", "claude-sonnet-5-5"]);
    expect(body.availableMonths).toEqual(["2026-11", "2026-10", "2026-09"]);
  });

  it("model-filteret gælder alle tal, men dropdownen får stadig alle modeller", async () => {
    const body = await (await get(PLATFORM_ADMIN, "from=2026-10-01&to=2026-10-31&model=claude-sonnet-5-5")).json();
    expect(body.monthly).toEqual([expect.objectContaining({ orgId: ORG_A, costUsd: 0.3, calls: 1 })]);
    expect(body.byModel).toEqual([expect.objectContaining({ model: "claude-sonnet-5-5" })]);
    expect(body.previous.byOrg).toEqual([]);
    expect(body.availableModels).toHaveLength(3);
    expect(body.filters).toEqual({ model: "claude-sonnet-5-5", orgId: null, userId: null });
  });

  it("forbrug pr. bruger med email, antal kald og sidst aktiv; baggrundsjobs uden bruger; dyreste først", async () => {
    const body = await (await get(PLATFORM_ADMIN, "from=2026-10-01&to=2026-10-31")).json();
    const orgA = body.byUser.filter((u: { orgId: string }) => u.orgId === ORG_A);
    expect(orgA).toEqual([
      expect.objectContaining({ userId: null, email: null, costUsd: 0.3, calls: 1 }),
      expect.objectContaining({ userId: userId(USER), email: USER, costUsd: 0.03, calls: 2, totalTokens: 220, lastActiveAt: "2026-10-20T09:30:00Z" }),
      expect.objectContaining({ userId: userId(ORG_ADMIN), email: ORG_ADMIN, costUsd: 0.001, calls: 1 }),
    ]);
  });

  it("orgId og userId filtrerer på én organisation eller bruger", async () => {
    const byOrg = await (await get(PLATFORM_ADMIN, `from=2026-10-01&to=2026-10-31&orgId=${ORG_B}`)).json();
    expect(byOrg.monthly).toEqual([expect.objectContaining({ orgId: ORG_B, costUsd: 0.005 })]);
    const byUser = await (await get(PLATFORM_ADMIN, `from=2026-10-01&to=2026-10-31&userId=${userId(USER)}`)).json();
    expect(byUser.byUser).toEqual([expect.objectContaining({ email: USER, calls: 2 })]);
    expect(byUser.previous.byOrg).toEqual([expect.objectContaining({ orgId: ORG_A, costUsd: 0.04 })]);
  });

  it("months bruges stadig, når from/to ikke er sat", async () => {
    const res = await get(PLATFORM_ADMIN, "months=3");
    expect(res.status).toBe(200);
    expect((await res.json()).months).toHaveLength(3);
  });

  it("afviser ugyldige filtre", async () => {
    for (const query of ["from=2026-10-01", "from=2026-10-31&to=2026-10-01", "from=2025-01-01&to=2026-10-31", "from=i-går&to=i-dag", "model=DROP%20TABLE", "orgId=abc", "userId=1"]) {
      expect((await get(PLATFORM_ADMIN, query)).status, query).toBe(400);
    }
  });

  it("filtrene er stadig kun for platform admins", async () => {
    expect((await get(ORG_ADMIN, `from=2026-10-01&to=2026-10-31&orgId=${ORG_A}`)).status).toBe(403);
    expect((await get(USER, `from=2026-10-01&to=2026-10-31&userId=${userId(USER)}`)).status).toBe(403);
  });
});

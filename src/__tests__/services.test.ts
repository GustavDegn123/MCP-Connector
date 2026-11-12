import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as z from "zod/v4";
import { FakeDatabase } from "./helpers/fake-supabase.js";

// Service layer'et (src/services): org-tjek og credentials for tools og agenter, validering og audit-log i runTool,
// Claude-klienten pr. organisation (org-nøgle med fallback til platformens) og den delte rate limit, Dinero og e-conomic bruger.

const fake = vi.hoisted(() => ({ db: null as unknown as FakeDatabase, platformClient: { platform: true } }));

vi.mock("../db/supabase.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/supabase.js")>()),
  supabase: () => fake.db.client(),
  constructionDb: () => fake.db.client("construction"),
  syncDb: () => fake.db.client("sync"),
}));

vi.mock("../connectors/microsoft/auth.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../connectors/microsoft/auth.js")>()),
  refreshTokenIfNeeded: async (userId: string) => `graph-token:${userId}`,
}));

vi.mock("../lib/anthropic.js", () => ({ anthropic: () => fake.platformClient, anthropicForKey: (apiKey: string) => ({ orgKey: apiKey }) }));

const { aiForTask, AI_TASKS, ConnectorBlockedError, defineConnectorTool, MODELS, OrgKeyRequiredError, isConnected, recordAudit, runTool, withConnection, waitForRateLimitSlot } = await import(
  "../services/index.js"
);
const { setAiConfig } = await import("../db/organizations.js");
const { createDineroClient } = await import("../connectors/dinero/auth.js");

const ORG_OUTLOOK = "00000000-0000-4000-8000-00000000000a";
const ORG_NO_OUTLOOK = "00000000-0000-4000-8000-00000000000b";
const ALLOWED = "anna@firma-a.dk";
const BLOCKED = "bo@firma-b.dk";

beforeEach(() => {
  fake.db = new FakeDatabase();
  vi.stubEnv("SQL_ENCRYPTION_KEY", "test-nøgle");
  fake.db.seed("organizations", [
    { id: ORG_OUTLOOK, name: "Firma A", active: true, enabled_personal_connectors: ["outlook"] },
    { id: ORG_NO_OUTLOOK, name: "Firma B", active: true, enabled_personal_connectors: ["economic"] },
  ]);
  fake.db.seed("users", [
    { email: ALLOWED, role: "user", active: true, org_id: ORG_OUTLOOK },
    { email: BLOCKED, role: "user", active: true, org_id: ORG_NO_OUTLOOK },
  ]);
  fake.db.seed("oauth_tokens", [
    { user_id: ALLOWED, provider: "outlook" },
    { user_id: BLOCKED, provider: "outlook" },
  ]);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("withConnection", () => {
  it("giver brugerens credentials, når organisationen har slået connectoren til", async () => {
    expect(await withConnection({ userId: ALLOWED }, "outlook", async (token) => token)).toBe(`graph-token:${ALLOWED}`);
  });

  it("stopper en bruger, hvis organisation har slået connectoren fra – også for agenter", async () => {
    const fn = vi.fn(async () => "sendt");
    await expect(withConnection({ userId: BLOCKED, channel: "agent" }, "outlook", fn)).rejects.toBeInstanceOf(ConnectorBlockedError);
    expect(fn).not.toHaveBeenCalled();
  });

  it("genbruger request-kontekstens token i stedet for at hente et nyt", async () => {
    const accessToken = vi.fn(async () => "request-token");
    expect(await withConnection({ userId: ALLOWED, accessToken }, "outlook", async (token) => token)).toBe("request-token");
    expect(accessToken).toHaveBeenCalledOnce();
  });

  it("isConnected kræver både org-tilladelse og en gemt forbindelse", async () => {
    expect(await isConnected(ALLOWED, "outlook")).toBe(true);
    expect(await isConnected(BLOCKED, "outlook")).toBe(false);
    expect(await isConnected(BLOCKED, "economic")).toBe(false);
  });
});

describe("runTool", () => {
  const schema = z.object({ subject: z.string().trim().min(1), password: z.string().optional(), count: z.number().default(1) });
  const sendTool = { ...defineConnectorTool("outlook", { name: "send_test", description: "", schema, annotations: { readOnlyHint: false }, auditAction: "email.send", run: async (token, args) => `${token}:${args.subject}:${args.count}` }), connector: "outlook" };
  const readTool = { ...sendTool, name: "read_test", auditAction: undefined, annotations: { readOnlyHint: true } };
  const ctx = (userId: string) => ({ userId, channel: "mcp" as const, accessToken: async () => `graph-token:${userId}` });

  it("validerer input, kører toolet med brugerens token og audit-logger det validerede input uden hemmeligheder", async () => {
    expect(await runTool(sendTool, ctx(ALLOWED), { subject: "  Tilbud  ", password: "hemmelig" })).toBe(`graph-token:${ALLOWED}:Tilbud:1`);
    const [entry] = fake.db.rows("audit_log");
    expect(entry).toMatchObject({ user_id: ALLOWED, org_id: ORG_OUTLOOK, connector: "outlook", action: "email.send", metadata: { channel: "mcp" } });
    expect(entry!.input).toMatchObject({ subject: "Tilbud", count: 1 });
    expect(JSON.stringify(entry!.input)).not.toContain("hemmelig");
  });

  it("afviser ugyldigt input og en blokeret connector uden at køre eller logge", async () => {
    await expect(runTool(sendTool, ctx(ALLOWED), { subject: "" })).rejects.toThrow();
    await expect(runTool(sendTool, ctx(BLOCKED), { subject: "Hej" })).rejects.toBeInstanceOf(ConnectorBlockedError);
    expect(fake.db.rows("audit_log")).toHaveLength(0);
  });

  it("logger ikke læsende tools", async () => {
    await runTool(readTool, ctx(ALLOWED), { subject: "Hej" });
    expect(fake.db.rows("audit_log")).toHaveLength(0);
  });
});

describe("recordAudit", () => {
  it("gemmer kanalen og renser input for hemmeligheder", async () => {
    await recordAudit({ channel: "agent", org_id: ORG_OUTLOOK, user_id: ALLOWED, connector: "inbox", action: "quote.decision", tool_name: "sales_agent", input: { quote_id: "q1", api_key: "sk-ant-x" } });
    const [entry] = fake.db.rows("audit_log");
    expect(entry).toMatchObject({ action: "quote.decision", metadata: { channel: "agent" }, input: { quote_id: "q1" } });
    expect(JSON.stringify(entry!.input)).not.toContain("sk-ant-x");
  });
});

describe("aiForTask (model pr. opgavetype)", () => {
  it("vælger modellen ud fra opgaven, ikke organisationen", async () => {
    await setAiConfig(ORG_OUTLOOK, { apiKey: "sk-ant-api03-organisationsnoegle" });
    expect(await aiForTask(ORG_OUTLOOK, "classification")).toMatchObject({ model: MODELS.haiku, keySource: "org" });
    expect(await aiForTask(ORG_OUTLOOK, "title_generation")).toMatchObject({ model: "claude-haiku-4-5" });
    expect(await aiForTask(ORG_OUTLOOK, "email_draft")).toMatchObject({ model: MODELS.sonnet, keySource: "org" });
    expect(MODELS.sonnet).toBe("claude-sonnet-5-5");
  });

  it("bruger organisationens egen nøgle (krypteret i databasen) til både Haiku- og Sonnet-opgaver", async () => {
    await setAiConfig(ORG_OUTLOOK, { apiKey: "sk-ant-api03-organisationsnoegle" });
    expect(JSON.stringify(fake.db.rows("organizations")[0]!.ai_config)).not.toContain("organisationsnoegle");
    expect((await aiForTask(ORG_OUTLOOK, "quote_generation")).client).toEqual({ orgKey: "sk-ant-api03-organisationsnoegle" });
    expect((await aiForTask(ORG_OUTLOOK, "chat")).client).toEqual({ orgKey: "sk-ant-api03-organisationsnoegle" });
  });

  it("Sonnet slår thinking fra (between_tools), Haiku sender ingen ekstra parametre", async () => {
    await setAiConfig(ORG_OUTLOOK, { apiKey: "sk-ant-api03-organisationsnoegle" });
    expect((await aiForTask(ORG_OUTLOOK, "inbox_scan")).params).toEqual({ thinking: { type: "between_tools" } });
    expect((await aiForTask(ORG_OUTLOOK, "classification")).params).toEqual({});
  });

  it("uden egen nøgle: platformens nøgle til Haiku-opgaver, og Sonnet-opgaver afvises uden kald", async () => {
    expect(await aiForTask(ORG_NO_OUTLOOK, "classification")).toMatchObject({ keySource: "platform", model: MODELS.haiku, client: fake.platformClient });
    expect(await aiForTask(null, "chat")).toMatchObject({ keySource: "platform", model: MODELS.haiku });
    for (const task of ["inbox_scan", "quote_generation", "email_draft", "complex_analysis"] as const) {
      await expect(aiForTask(ORG_NO_OUTLOOK, task)).rejects.toBeInstanceOf(OrgKeyRequiredError);
      await expect(aiForTask(null, task)).rejects.toBeInstanceOf(OrgKeyRequiredError);
    }
  });

  it("alle opgavetyper er Haiku eller Sonnet", () => {
    expect(new Set(Object.values(AI_TASKS))).toEqual(new Set(["haiku", "sonnet"]));
  });

  it("organisationer kan ikke sætte en model; en gammel gemt model ignoreres", async () => {
    await expect(setAiConfig(ORG_OUTLOOK, { model: "claude-opus-5-5" })).rejects.toThrow(/vælges af platformen/);
    // Ældre klienter sender model: null; det accepteres og ignoreres.
    expect(await setAiConfig(ORG_OUTLOOK, { model: null, maxTokens: 2048 })).toEqual({ maxTokens: 2048 });
    fake.db.rows("organizations")[1]!.ai_config = { model: "claude-opus-5-5" };
    expect(await aiForTask(ORG_NO_OUTLOOK, "chat")).toMatchObject({ model: MODELS.haiku, keySource: "platform" });
  });
});

describe("rate limit (Dinero og e-conomic)", () => {
  it("venter på en ledig plads, når grænsen er nået", async () => {
    vi.useFakeTimers();
    for (let i = 0; i < 2; i++) await waitForRateLimitSlot("test:a", 2, 1000);
    let done = false;
    const third = waitForRateLimitSlot("test:a", 2, 1000).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(500);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(600);
    await third;
    expect(done).toBe(true);
  });

  it("sender kaldet alligevel, hvis databasen ikke svarer", async () => {
    fake.db.rpcHandlers = {};
    await expect(waitForRateLimitSlot("test:a", 1, 1000)).resolves.toBeUndefined();
  });

  it("Dinero-kald tager en plads i databasen pr. API-nøgle (hashet)", async () => {
    vi.stubEnv("DINERO_CLIENT_ID", "id");
    vi.stubEnv("DINERO_CLIENT_SECRET", "secret");
    const fetchMock = vi.fn(async (url: string | URL) =>
      String(url).includes("oauth/token")
        ? new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { status: 200 })
        : new Response(JSON.stringify({ Name: "Kunde" }), { status: 200 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      await createDineroClient("dinero-api-nøgle", "123").get("/contacts/x");
      const calls = fake.db.rows("rate_limit_calls");
      expect(calls).toHaveLength(1);
      expect(calls[0]!.key).toMatch(/^dinero:[0-9a-f]{64}$/);
      expect(String(calls[0]!.key)).not.toContain("dinero-api-nøgle");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

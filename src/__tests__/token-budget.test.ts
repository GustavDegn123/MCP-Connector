import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";

// Månedlig AI-kvote pr. organisation: forbruget fra usage_log i indeværende måned mod organizations.monthly_token_limit.

const fake = vi.hoisted(() => ({ db: null as unknown as FakeDatabase }));
vi.mock("../db/supabase.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/supabase.js")>()),
  supabase: () => fake.db.client(),
}));

const { assertTokenBudget, checkTokenBudget, clearTokenBudgetCache, TOKEN_BUDGET_MESSAGE, TokenBudgetExceededError } = await import("../services/token-budget.js");
const { createOrganization, updateOrganization, PLAN_TOKEN_LIMITS } = await import("../db/organizations.js");

const ORG = "00000000-0000-0000-0000-00000000000a";
const OTHER = "00000000-0000-0000-0000-00000000000b";
const now = new Date();
const thisMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 12)).toISOString();
const lastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15)).toISOString();

function seed(limit: number | null) {
  fake.db.seed("organizations", [
    { id: ORG, name: "Firma", slug: "firma", plan: "trial", monthly_token_limit: limit },
    { id: OTHER, name: "Andet", slug: "andet", plan: "trial", monthly_token_limit: 100 },
  ]);
  fake.db.seed("usage_log", [
    { user_id: "a@firma.dk", org_id: ORG, tool_name: null, model: "claude-haiku", input_tokens: 300, output_tokens: 100, created_at: thisMonth },
    { user_id: "b@firma.dk", org_id: ORG, tool_name: null, model: "claude-haiku", input_tokens: 150, output_tokens: 50, created_at: thisMonth },
    // Tool-kald tæller ikke; sidste måned og andre organisationer heller ikke.
    { user_id: "a@firma.dk", org_id: ORG, tool_name: "search_everywhere", model: null, input_tokens: 0, output_tokens: 0, created_at: thisMonth },
    { user_id: "a@firma.dk", org_id: ORG, tool_name: null, model: "claude-haiku", input_tokens: 9_000, output_tokens: 1_000, created_at: lastMonth },
    { user_id: "c@andet.dk", org_id: OTHER, tool_name: null, model: "claude-haiku", input_tokens: 5_000, output_tokens: 5_000, created_at: thisMonth },
  ]);
}

beforeEach(() => {
  fake.db = new FakeDatabase();
  clearTokenBudgetCache();
});

describe("checkTokenBudget", () => {
  it("summerer kun organisationens tokens i indeværende måned", async () => {
    seed(1_000);
    expect(await checkTokenBudget(ORG)).toEqual({ allowed: true, used: 600, limit: 1_000, remaining: 400 });
  });

  it("afviser, når forbruget har nået grænsen", async () => {
    seed(600);
    expect(await checkTokenBudget(ORG)).toEqual({ allowed: false, used: 600, limit: 600, remaining: 0 });
  });

  it("NULL er ubegrænset", async () => {
    seed(null);
    expect(await checkTokenBudget(ORG)).toEqual({ allowed: true, used: 600, limit: null, remaining: null });
  });
});

describe("assertTokenBudget", () => {
  it("kaster den venlige besked, når kvoten er brugt op", async () => {
    seed(500);
    const error = await assertTokenBudget(ORG).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(TokenBudgetExceededError);
    expect((error as Error).message).toBe(TOKEN_BUDGET_MESSAGE);
    expect(TOKEN_BUDGET_MESSAGE).toBe("Jeres organisation har brugt sin månedlige AI-kvote. Kontakt ABSALO for at opgradere.");
  });

  it("lader kald under grænsen, uden organisation og ubegrænsede organisationer igennem", async () => {
    seed(1_000);
    await expect(assertTokenBudget(ORG)).resolves.toBeUndefined();
    await expect(assertTokenBudget(null)).resolves.toBeUndefined();
  });
});

describe("Grænsen fra planen", () => {
  it("en ny organisation får sin plans grænse, og et planskift sætter den nye plans grænse", async () => {
    const org = await createOrganization("Ny", "ny", "starter", "admin-id");
    const row = () => fake.db.rows("organizations").find((o) => o.id === org.id)!;
    expect(row().monthly_token_limit).toBe(PLAN_TOKEN_LIMITS.starter);
    await updateOrganization(org.id, { plan: "enterprise" });
    expect(row().monthly_token_limit).toBe(10_000_000);
    // Andre ændringer rører ikke grænsen.
    row().monthly_token_limit = null;
    await updateOrganization(org.id, { name: "Nyt navn" });
    expect(row().monthly_token_limit).toBeNull();
  });

  it("standardgrænserne pr. plan", () => {
    expect(PLAN_TOKEN_LIMITS).toEqual({ trial: 500_000, starter: 2_000_000, professional: 5_000_000, enterprise: 10_000_000 });
  });
});

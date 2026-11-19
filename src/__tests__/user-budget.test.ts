import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";

// Månedligt AI-budget i DKK pr. bruger (services/user-budget.ts): brugerens kald på platformens nøgle i indeværende måned fra
// ai_usage_logs, prissat pr. token-type og omregnet med 7 DKK pr. USD.

const fake = vi.hoisted(() => ({ db: null as unknown as FakeDatabase, down: false }));
vi.mock("../db/supabase.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/supabase.js")>()),
  supabase: () => {
    if (fake.down) throw new Error("databasen svarer ikke");
    return fake.db.client();
  },
}));

const { assertUserBudget, checkUserBudget, clearUserBudgetCache, UserBudgetExceededError } = await import("../services/user-budget.js");

const STARTER = "00000000-0000-0000-0000-00000000000a";
const PRO = "00000000-0000-0000-0000-00000000000b";
const ENTERPRISE = "00000000-0000-0000-0000-00000000000c";
const ABSALO = "00000000-0000-0000-0000-00000000000d";
const LEGACY = "00000000-0000-0000-0000-00000000000e";
// Faste id'er: email → id gemmes for processens levetid (services/usage-tracking.ts).
const ANNA = { id: "00000000-0000-0000-0000-0000000000a1", email: "anna@starter.dk" };
const BO = { id: "00000000-0000-0000-0000-0000000000b1", email: "bo@starter.dk" };
const now = new Date();
const thisMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 12)).toISOString();
const lastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15)).toISOString();

const log = (org_id: string, user_id: string, model: string, tokens: Partial<Record<"input_tokens" | "output_tokens" | "cache_read_tokens" | "cache_creation_tokens", number>>, extra: Record<string, unknown> = {}) => ({
  org_id, user_id, model, task_type: "chat", key_source: "platform", cost_usd: null, created_at: thisMonth,
  input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0, ...tokens, ...extra,
});

beforeEach(() => {
  fake.db = new FakeDatabase();
  fake.down = false;
  clearUserBudgetCache();
  fake.db.seed("organizations", [
    { id: STARTER, name: "Starter", slug: "starter", plan: "starter" },
    { id: PRO, name: "Pro", slug: "pro", plan: "pro" },
    { id: ENTERPRISE, name: "Enterprise", slug: "enterprise", plan: "enterprise" },
    { id: ABSALO, name: "ABSALO", slug: "absalo", plan: "starter" },
    { id: LEGACY, name: "Gammel", slug: "gammel", plan: "trial" },
  ]);
  fake.db.seed("users", [
    { ...ANNA, org_id: STARTER },
    { ...BO, org_id: STARTER },
  ]);
});

describe("checkUserBudget", () => {
  it("prissætter input, output og cache-læsning hver for sig og omregner til DKK", async () => {
    fake.db.seed("ai_usage_logs", [
      // Haiku 5.5: 1.000.000 × $0.10 + 200.000 × $0.50 = $0.20 → 1,40 kr.
      log(STARTER, ANNA.id, "claude-haiku-5-5", { input_tokens: 1_000_000, output_tokens: 200_000 }),
      // Sonnet 5.5 cache-læsning: 10.000.000 × $0.10 = $1.00 → 7,00 kr. (fuld input-pris ville være 140 kr.).
      log(STARTER, ANNA.id, "claude-sonnet-5-5", { cache_read_tokens: 10_000_000 }),
      // Tæller ikke: organisationens egen nøgle, sidste måned, en anden bruger.
      log(STARTER, ANNA.id, "claude-sonnet-5-5", { output_tokens: 10_000_000 }, { key_source: "org" }),
      log(STARTER, ANNA.id, "claude-haiku-5-5", { output_tokens: 10_000_000 }, { created_at: lastMonth }),
      log(STARTER, BO.id, "claude-haiku-5-5", { output_tokens: 10_000_000 }),
    ]);
    expect(await checkUserBudget(ANNA.email, STARTER)).toEqual({ allowed: true, usedDkk: 8.4, limitDkk: 87, remainingDkk: 78.6 });
  });

  it("afviser, når brugeren har nået planens budget", async () => {
    // 30.000.000 output-tokens på Haiku 5.5 = $15 = 105 kr. > 87 kr.
    fake.db.seed("ai_usage_logs", [log(STARTER, BO.id, "claude-haiku-5-5", { output_tokens: 30_000_000 })]);
    expect(await checkUserBudget(BO.email, STARTER)).toMatchObject({ allowed: false, usedDkk: 105, limitDkk: 87, remainingDkk: 0 });
  });

  it("pro har 150 kr., enterprise 500 kr., en udgået plan er starter, og absalo er ubegrænset", async () => {
    const unlimited = { allowed: true, usedDkk: 0, limitDkk: null, remainingDkk: null };
    expect(await checkUserBudget("x@pro.dk", PRO)).toEqual({ allowed: true, usedDkk: 0, limitDkk: 150, remainingDkk: 150 });
    expect(await checkUserBudget("x@gammel.dk", LEGACY)).toMatchObject({ limitDkk: 87 });
    expect(await checkUserBudget("x@enterprise.dk", ENTERPRISE)).toEqual({ allowed: true, usedDkk: 0, limitDkk: 500, remainingDkk: 500 });
    // Undtagelsen gælder på slug'en, uanset hvilken plan der står i databasen.
    expect(await checkUserBudget("x@absalo.dk", ABSALO)).toEqual(unlimited);
  });
});

describe("organisationens eget budget (monthly_budget_dkk)", () => {
  it("overskriver planens budget, også for starter; absalo forbliver ubegrænset", async () => {
    const org = (id: string) => fake.db.rows("organizations").find((o) => o.id === id)!;
    org(ENTERPRISE).monthly_budget_dkk = "1200.00";
    org(STARTER).monthly_budget_dkk = 50;
    org(ABSALO).monthly_budget_dkk = 10;
    expect(await checkUserBudget("x@enterprise.dk", ENTERPRISE)).toMatchObject({ limitDkk: 1200 });
    expect(await checkUserBudget(ANNA.email, STARTER)).toMatchObject({ limitDkk: 50 });
    expect(await checkUserBudget("x@absalo.dk", ABSALO)).toMatchObject({ limitDkk: null });
  });
});

describe("assertUserBudget", () => {
  it("kaster en dansk besked, når budgettet er brugt op", async () => {
    fake.db.seed("ai_usage_logs", [log(STARTER, BO.id, "claude-haiku-5-5", { output_tokens: 30_000_000 })]);
    const err = await assertUserBudget(BO.email, STARTER).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UserBudgetExceededError);
    expect((err as Error).message).toContain("månedlige AI-budget på 87 kr.");
  });

  it("brugere uden organisation har intet budget, og en databasefejl lader kaldet gå igennem", async () => {
    await expect(assertUserBudget(ANNA.email, null)).resolves.toBeUndefined();
    fake.down = true;
    await expect(assertUserBudget(ANNA.email, STARTER)).resolves.toBeUndefined();
  });
});

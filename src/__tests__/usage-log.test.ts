import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";

// Forbrugsloggen (usage_log, db/usage.ts) til platform admins oversigter: organisationens tokens i indeværende måned.

const fake = vi.hoisted(() => ({ db: null as unknown as FakeDatabase }));
vi.mock("../db/supabase.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/supabase.js")>()),
  supabase: () => fake.db.client(),
}));

const { getOrgUsageSummary } = await import("../db/usage.js");

const ORG = "00000000-0000-0000-0000-00000000000a";
const OTHER = "00000000-0000-0000-0000-00000000000b";
const now = new Date();
const thisMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 12)).toISOString();
const lastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15)).toISOString();

beforeEach(() => {
  fake.db = new FakeDatabase();
  fake.db.seed("usage_log", [
    { user_id: "a@firma.dk", org_id: ORG, tool_name: null, model: "claude-haiku-5-5", input_tokens: 300, output_tokens: 100, created_at: thisMonth },
    // Salgsagentens kald har både tool_name og model og tæller med tokens som et API-kald.
    { user_id: "a@firma.dk", org_id: ORG, tool_name: "inbox-scan", model: "claude-sonnet-5-5", input_tokens: 1_000_000, output_tokens: 200_000, created_at: thisMonth },
    // Et tool-kald har ingen model og ingen tokens; sidste måned og andre organisationer tæller ikke.
    { user_id: "a@firma.dk", org_id: ORG, tool_name: "search_everywhere", model: null, input_tokens: 0, output_tokens: 0, created_at: thisMonth },
    { user_id: "a@firma.dk", org_id: ORG, tool_name: null, model: "claude-haiku-5-5", input_tokens: 9_000, output_tokens: 1_000, created_at: lastMonth },
    { user_id: "c@andet.dk", org_id: OTHER, tool_name: null, model: "claude-haiku-5-5", input_tokens: 5_000, output_tokens: 5_000, created_at: thisMonth },
  ]);
});

describe("getOrgUsageSummary", () => {
  it("tæller salgsagentens tokens med og prissætter dem", async () => {
    const summary = await getOrgUsageSummary(ORG);
    expect(summary).toMatchObject({ inputTokens: 1_000_300, outputTokens: 200_100, totalTokens: 1_200_400, apiCalls: 2 });
    // Sonnet 5.5: 1.000.000 × $2 + 200.000 × $10 = $4; Haiku 5.5: (300 × 0,10 + 100 × 0,50) / 1e6 ≈ $0. Afrundet til hele cent.
    expect(summary.estimatedCostUsd).toBe(4);
    expect(summary.topTools).toEqual([{ toolName: "search_everywhere", calls: 1 }]);
  });
});

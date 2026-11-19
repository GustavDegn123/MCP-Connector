import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeDatabase } from "./helpers/fake-supabase.js";

// Planernes grænser for tilbud pr. måned, forbundne postkasser og aktive agenter (services/tier-gating.ts).

const fake = vi.hoisted(() => ({ db: null as unknown as FakeDatabase }));
vi.mock("../db/supabase.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/supabase.js")>()),
  supabase: () => fake.db.client(),
  constructionDb: () => fake.db.client("construction"),
}));

const { checkAgentLimit, checkMailboxLimit, checkTilbudLimit, TierLimitError } = await import("../services/tier-gating.js");

const STARTER = "00000000-0000-0000-0000-00000000000a";
const PRO = "00000000-0000-0000-0000-00000000000b";
const ENTERPRISE = "00000000-0000-0000-0000-00000000000c";
const ABSALO = "00000000-0000-0000-0000-00000000000d";
const now = new Date();
const thisMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1, 12)).toISOString();
const lastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15)).toISOString();

beforeEach(() => {
  fake.db = new FakeDatabase();
  fake.db.seed("organizations", [
    { id: STARTER, name: "Starter", slug: "starter", plan: "starter" },
    { id: PRO, name: "Pro", slug: "pro", plan: "pro" },
    { id: ENTERPRISE, name: "Enterprise", slug: "enterprise", plan: "enterprise" },
    { id: ABSALO, name: "ABSALO", slug: "absalo", plan: "starter" },
  ]);
});

const quotes = (orgId: string, n: number, created_by: string | null, created_at = thisMonth) =>
  fake.db.seed("construction.quotes", Array.from({ length: n }, () => ({ org_id: orgId, created_by, created_at })));

describe("checkTilbudLimit", () => {
  it("starter: 20 tilbud om måneden pr. bruger; sidste måned, andre brugere og tilbud uden bruger tæller ikke", async () => {
    quotes(STARTER, 19, "anna@starter.dk");
    quotes(STARTER, 5, "anna@starter.dk", lastMonth);
    quotes(STARTER, 30, "bo@starter.dk");
    quotes(STARTER, 30, null);
    await expect(checkTilbudLimit("anna@starter.dk", STARTER)).resolves.toBeUndefined();
    quotes(STARTER, 1, "anna@starter.dk");
    const err = await checkTilbudLimit("anna@starter.dk", STARTER).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TierLimitError);
    expect((err as Error).message).toBe("Du har brugt dine 20 tilbud denne måned. Kontakt ABSALO for at opgradere jeres plan.");
  });

  it("pro, enterprise og absalo er ubegrænsede", async () => {
    for (const org of [PRO, ENTERPRISE, ABSALO]) {
      quotes(org, 50, "a@firma.dk");
      await expect(checkTilbudLimit("a@firma.dk", org)).resolves.toBeUndefined();
    }
  });
});

describe("checkMailboxLimit", () => {
  const mailboxes = (orgId: string, emails: string[], { inactive = [] as string[] } = {}) => {
    fake.db.seed("users", emails.map((email) => ({ email, org_id: orgId, active: !inactive.includes(email) })));
    fake.db.seed("oauth_tokens", emails.map((email) => ({ user_id: email, provider: "outlook" })));
  };

  it("starter: 1 postkasse", async () => {
    await expect(checkMailboxLimit(STARTER)).resolves.toBeUndefined();
    mailboxes(STARTER, ["a@starter.dk"]);
    const err = await checkMailboxLimit(STARTER).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TierLimitError);
    expect((err as Error).message).toContain("1 postkasse");
  });

  it("pro: 3 postkasser; deaktiverede brugere tæller ikke", async () => {
    mailboxes(PRO, ["a@pro.dk", "b@pro.dk", "c@pro.dk"], { inactive: ["c@pro.dk"] });
    await expect(checkMailboxLimit(PRO)).resolves.toBeUndefined();
    mailboxes(PRO, ["d@pro.dk"]);
    await expect(checkMailboxLimit(PRO)).rejects.toBeInstanceOf(TierLimitError);
  });
});

describe("checkAgentLimit", () => {
  it("starter: 3 aktive agenter; alle 6 er aktive som standard", async () => {
    await expect(checkAgentLimit(STARTER)).rejects.toBeInstanceOf(TierLimitError);
    fake.db.rows("organizations").find((o) => o.id === STARTER)!.agent_settings = { paused: { quotes: true, invoicing: true, project: true, finance: true } };
    await expect(checkAgentLimit(STARTER)).resolves.toBeUndefined();
  });

  it("pro, enterprise og absalo er ubegrænsede; absalo også for postkasser", async () => {
    for (const org of [PRO, ENTERPRISE, ABSALO]) await expect(checkAgentLimit(org)).resolves.toBeUndefined();
    fake.db.seed("users", ["a@absalo.dk", "b@absalo.dk"].map((email) => ({ email, org_id: ABSALO, active: true })));
    fake.db.seed("oauth_tokens", ["a@absalo.dk", "b@absalo.dk"].map((user_id) => ({ user_id, provider: "outlook" })));
    await expect(checkMailboxLimit(ABSALO)).resolves.toBeUndefined();
  });
});

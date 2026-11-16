import { supabase } from "../db/supabase.js";
import { getOrgUsageSummary } from "../db/usage.js";
import { PLAN_TOKEN_LIMITS } from "../db/organizations.js";
import { logWarning } from "../lib/log.js";

// Månedlig AI-kvote pr. organisation (organizations.monthly_token_limit, supabase/032_monthly_token_limit.sql; NULL = ubegrænset).
// Forbruget er organisationens tokens i indeværende kalendermåned (UTC) fra usage_log: samme tal som Forbrug-siden
// (getOrgUsageSummary). Chatten tjekker kvoten før hvert kald til Claude (api/chat-tools.ts, chatSettings).

export { PLAN_TOKEN_LIMITS };

export const TOKEN_BUDGET_MESSAGE = "Jeres organisation har brugt sin månedlige AI-kvote. Kontakt ABSALO for at opgradere.";

export interface TokenBudget {
  allowed: boolean;
  used: number;
  limit: number | null;
  remaining: number | null;
}

// Kvoten er brugt op; intet kald er sendt til Claude.
export class TokenBudgetExceededError extends Error {
  constructor(readonly budget: TokenBudget) {
    super(TOKEN_BUDGET_MESSAGE);
    this.name = "TokenBudgetExceededError";
  }
}

// Forbruget summeres fra alle månedens rækker; resultatet gemmes et halvt minut pr. organisation, så en samtale med mange
// beskeder ikke henter dem igen hver gang. En organisation kan derfor gå lidt over grænsen inden for det halve minut.
const CACHE_MS = 30_000;
const cache = new Map<string, { budget: TokenBudget; expiresAt: number }>();

async function monthlyLimit(orgId: string): Promise<number | null> {
  const { data, error } = await supabase().from("organizations").select("monthly_token_limit").eq("id", orgId).maybeSingle();
  if (error) throw new Error(`Kunne ikke hente AI-kvoten: ${error.message}`);
  const limit = data?.monthly_token_limit;
  return limit === null || limit === undefined ? null : Number(limit);
}

export async function checkTokenBudget(orgId: string): Promise<TokenBudget> {
  const cached = cache.get(orgId);
  if (cached && cached.expiresAt > Date.now()) return cached.budget;

  const [limit, usage] = await Promise.all([monthlyLimit(orgId), getOrgUsageSummary(orgId)]);
  const used = usage.totalTokens;
  const budget: TokenBudget =
    limit === null
      ? { allowed: true, used, limit: null, remaining: null }
      : { allowed: used < limit, used, limit, remaining: Math.max(0, limit - used) };
  cache.set(orgId, { budget, expiresAt: Date.now() + CACHE_MS });
  return budget;
}

// Til chatten: kaster TokenBudgetExceededError, når kvoten er brugt op. Brugere uden organisation har ingen kvote.
// Kan kvoten ikke slås op (fx før migration 032), tillades kaldet: en fejl i opslaget må ikke lukke chatten for alle.
export async function assertTokenBudget(orgId: string | null): Promise<void> {
  if (!orgId) return;
  let budget: TokenBudget;
  try {
    budget = await checkTokenBudget(orgId);
  } catch (err) {
    logWarning(`[AI-kvote] Kunne ikke tjekke kvoten for ${orgId}; kaldet tillades`, err);
    return;
  }
  if (!budget.allowed) throw new TokenBudgetExceededError(budget);
}

// Til tests: ryd cachen.
export function clearTokenBudgetCache(): void {
  cache.clear();
}

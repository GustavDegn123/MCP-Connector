import { supabase } from "../db/supabase.js";
import { getOrgTier } from "../db/organizations.js";
import { currentMonthRange } from "../db/usage.js";
import { logWarning } from "../lib/log.js";
import { costUsd } from "./model-config.js";
import { userIdFor } from "./usage-tracking.js";

// Månedligt AI-budget i DKK pr. bruger for planer med monthlyBudgetDkk (starter 87 kr., pro 150 kr.; PLAN_FEATURES i
// db/organizations.ts). Forbruget er brugerens kald i indeværende kalendermåned (UTC) fra ai_usage_logs, prissat pr. token-type
// med services/model-config.ts (costUsd): input, output, cache-læsning (Haiku 0,1×, Sonnet/Opus 5.5 0,05× input-prisen) og
// cache-skrivning (1,25×). Alle kald kører på platformens nøgle (services/ai.ts); rækker med key_source "org" er fra før det
// og blev betalt af organisationen selv, så de tæller ikke. Platformens egen organisation (UNLIMITED_ORG_SLUG) har intet budget.
// Tjekkes før hvert kald til Claude i chatten (api/chat-tools.ts) og i salgsagenten (jobs/agent-common.ts).
//
// Eksempel (Haiku 5.5, $0.10 / $0.50 / $0.01 pr. MTok, 7 DKK pr. USD): en chat-runde med 2.000 input, 30.000 cache-læste og
// 500 output tokens koster (2000×0,10 + 30000×0,01 + 500×0,50) / 1.000.000 = 0,00075 USD = 0,00525 kr. Starter-budgettet på
// 87 kr. rækker til ca. 16.500 sådanne runder om måneden. Med cachen talt som fuld input-pris ville runden koste
// (32000×0,10 + 500×0,50) / 1.000.000 = 0,00345 USD = 0,02415 kr., 4,6× så meget.

export const USD_TO_DKK = 7;

export interface UserBudget {
  allowed: boolean;
  usedDkk: number;
  // null: planen har intet budget (ubegrænset).
  limitDkk: number | null;
  remainingDkk: number | null;
}

export class UserBudgetExceededError extends Error {
  constructor(readonly budget: UserBudget) {
    super(
      `Du har brugt dit månedlige AI-budget på ${budget.limitDkk} kr. Det nulstilles den 1. i næste måned. ` +
        "Kontakt din administrator eller ABSALO, hvis I vil opgradere jeres plan.",
    );
    this.name = "UserBudgetExceededError";
  }
}

// Ét opslag pr. bruger og organisation hvert minut. Inden for minuttet kan en bruger derfor gå lidt over budgettet.
const CACHE_MS = 60_000;
const cache = new Map<string, { budget: UserBudget; expiresAt: number }>();

const PAGE_SIZE = 1000;

interface CostRow {
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_creation_tokens: number;
  cost_usd: string | number | null;
}

// Rækkens pris i USD ud fra tokens; for en model uden kendt pris bruges den gemte cost_usd (eller 0).
function rowCostUsd(row: CostRow): number {
  const cost = costUsd(row.model, {
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cacheReadTokens: row.cache_read_tokens,
    cacheCreationTokens: row.cache_creation_tokens,
  });
  return cost ?? Number(row.cost_usd ?? 0);
}

// Brugerens forbrug i DKK i indeværende måned på platformens nøgle. Supabase giver højst 1000 rækker ad gangen.
async function monthlyCostDkk(userUuid: string, orgId: string): Promise<number> {
  const { start, end } = currentMonthRange();
  let usd = 0;
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase()
      .from("ai_usage_logs")
      .select("model, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, cost_usd")
      .eq("user_id", userUuid)
      .eq("org_id", orgId)
      .eq("key_source", "platform")
      .gte("created_at", start.toISOString())
      .lt("created_at", end.toISOString())
      .order("created_at")
      .order("id")
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(`Kunne ikke hente AI-forbruget: ${error.message}`);
    for (const row of (data ?? []) as CostRow[]) usd += rowCostUsd(row);
    if ((data ?? []).length < PAGE_SIZE) break;
  }
  return Math.round(usd * USD_TO_DKK * 100) / 100;
}

// userId er brugerens email (som ctx.userId i chatten og agenterne).
export async function checkUserBudget(userId: string, orgId: string): Promise<UserBudget> {
  const key = `${orgId}:${userId}`;
  const cached = cache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.budget;

  const limitDkk = (await getOrgTier(orgId))?.features.monthlyBudgetDkk ?? null;
  let budget: UserBudget;
  if (limitDkk === null) {
    budget = { allowed: true, usedDkk: 0, limitDkk: null, remainingDkk: null };
  } else {
    const userUuid = await userIdFor(userId);
    const usedDkk = userUuid ? await monthlyCostDkk(userUuid, orgId) : 0;
    budget = { allowed: usedDkk < limitDkk, usedDkk, limitDkk, remainingDkk: Math.max(0, Math.round((limitDkk - usedDkk) * 100) / 100) };
  }
  cache.set(key, { budget, expiresAt: Date.now() + CACHE_MS });
  return budget;
}

// Kaster UserBudgetExceededError, når brugerens budget er brugt op; intet kald er sendt til Claude. Uden organisation intet
// budget. Kan budgettet ikke slås op, tillades kaldet: en fejl i opslaget må ikke lukke AI'en for alle.
export async function assertUserBudget(userId: string, orgId: string | null): Promise<void> {
  if (!orgId) return;
  let budget: UserBudget;
  try {
    budget = await checkUserBudget(userId, orgId);
  } catch (err) {
    logWarning(`[AI-budget] Kunne ikke tjekke budgettet for ${userId} i ${orgId}; kaldet tillades`, err);
    return;
  }
  if (!budget.allowed) throw new UserBudgetExceededError(budget);
}

// Til tests: ryd cachen.
export function clearUserBudgetCache(): void {
  cache.clear();
}

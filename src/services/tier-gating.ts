import { AGENT_SLUGS } from "../config/agents.js";
import { getAgentSettings, isPaused } from "../db/agent-settings.js";
import { getOrgTier, type PlanFeatures } from "../db/organizations.js";
import { constructionDb, supabase } from "../db/supabase.js";
import { currentMonthRange } from "../db/usage.js";
import { logWarning } from "../lib/log.js";

// Prisplanernes grænser for tilbud, postkasser og agenter (PLAN_FEATURES i db/organizations.ts; null = ubegrænset). Enterprise
// og platformens egen organisation (UNLIMITED_ORG_SLUG) har ingen grænser og slipper igennem uden opslag af forbruget. Hvert tjek
// kaldes, før der tilføjes én mere, og kaster TierLimitError, når brugeren eller organisationen allerede har nået grænsen:
// - checkTilbudLimit: før salgsagenten vurderer et nyt lead (jobs/process-lead.ts), som kan blive til et tilbud.
// - checkMailboxLimit: før en ny Outlook-postkasse forbindes (auth/routes.ts: /auth/callback).
// - checkAgentLimit: før en pauset agent sættes aktiv (connectors/agents/agents-page.ts: updateAgentSettings).

export class TierLimitError extends Error {
  readonly status = 403;
  constructor(message: string) {
    super(message);
    this.name = "TierLimitError";
  }
}

const UPGRADE = "Kontakt ABSALO for at opgradere jeres plan.";

async function featuresFor(orgId: string): Promise<PlanFeatures | null> {
  return (await getOrgTier(orgId))?.features ?? null;
}

// Tilbud, brugeren (email) har oprettet i organisationen i indeværende kalendermåned (UTC): quotes.created_by, som sættes af
// db/quotes.ts (createQuote). Tilbud fra før kolonnen fandtes (supabase/035_quote_created_by.sql) har ingen bruger og tæller ikke.
export async function countUserQuotesThisMonth(userId: string, orgId: string): Promise<number> {
  const { start } = currentMonthRange();
  const { count, error } = await constructionDb()
    .from("quotes")
    .select("id", { count: "exact", head: true })
    .eq("org_id", orgId)
    .eq("created_by", userId)
    .gte("created_at", start.toISOString());
  if (error) throw new Error(`Kunne ikke tælle tilbud: ${error.message}`);
  return count ?? 0;
}

// Grænsen er pr. bruger: userId er brugeren eller postkassens ejer (email), tilbuddet oprettes for. Kan tilbuddene ikke tælles
// (fx før migration 035), tillades det: en fejl i opslaget må ikke stoppe salgsagenten.
export async function checkTilbudLimit(userId: string, orgId: string): Promise<void> {
  const limit = (await featuresFor(orgId))?.tilbudLimit ?? null;
  if (limit === null) return;
  let count: number;
  try {
    count = await countUserQuotesThisMonth(userId, orgId);
  } catch (err) {
    logWarning(`[Plan] Kunne ikke tælle tilbud for ${userId} i ${orgId}; tilbuddet tillades`, err);
    return;
  }
  if (count >= limit) throw new TierLimitError(`Du har brugt dine ${limit} tilbud denne måned. ${UPGRADE}`);
}

// Aktive postkasser: aktive brugere i organisationen, der har forbundet Outlook.
export async function checkMailboxLimit(orgId: string): Promise<void> {
  const limit = (await featuresFor(orgId))?.mailboxLimit ?? null;
  if (limit === null) return;
  const { data: users, error } = await supabase().from("users").select("email").eq("org_id", orgId).or("active.is.null,active.eq.true");
  if (error) throw new Error(`Kunne ikke hente brugere: ${error.message}`);
  const emails = (users ?? []).map((row) => row.email as string);
  if (!emails.length) return;
  const { count, error: tokensError } = await supabase()
    .from("oauth_tokens")
    .select("user_id", { count: "exact", head: true })
    .eq("provider", "outlook")
    .in("user_id", emails);
  if (tokensError) throw new Error(`Kunne ikke tælle postkasser: ${tokensError.message}`);
  if ((count ?? 0) >= limit) {
    throw new TierLimitError(`Jeres plan giver ${limit === 1 ? "1 postkasse" : `${limit} postkasser`}, og de er allerede forbundet. ${UPGRADE}`);
  }
}

// Aktive agenter: de agenter på Agenter-siden, der ikke er pauset.
export async function checkAgentLimit(orgId: string): Promise<void> {
  const limit = (await featuresFor(orgId))?.agentLimit ?? null;
  if (limit === null) return;
  const settings = await getAgentSettings(orgId);
  const active = AGENT_SLUGS.filter((slug) => !isPaused(settings, slug)).length;
  if (active >= limit) {
    throw new TierLimitError(`Jeres plan giver ${limit} aktive agenter, og I har ${active}. Sæt en anden agent på pause først, eller ${UPGRADE.charAt(0).toLowerCase()}${UPGRADE.slice(1)}`);
  }
}

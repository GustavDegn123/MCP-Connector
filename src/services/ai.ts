import Anthropic from "@anthropic-ai/sdk";
import { getAiConfig } from "../db/organizations.js";
import { anthropic } from "../lib/anthropic.js";

// Claude-klienten for en organisation, til chatten og agenterne. Organisationens AI-konfiguration (organizations.ai_config,
// sat i admin) bestemmer nøgle og model; manglende felter falder tilbage til platformens.

// Standardmodel, når organisationen ikke har valgt en: hurtig og billig nok til chat, klassificering og korte mails.
export const DEFAULT_MODEL = "claude-haiku-4-5-20251001";

export interface OrgAi {
  client: Anthropic;
  model: string;
  // undefined: kalderen bruger sin egen grænse.
  maxTokens: number | undefined;
  // "org": organisationens egen Anthropic-nøgle (de betaler). "platform": vores nøgle (ANTHROPIC_INTERNAL_API_KEY; vi betaler).
  keySource: "org" | "platform";
}

// En agentkørsel laver mange kald pr. organisation; konfigurationen slås op højst én gang i minuttet pr. organisation.
// En ændring i admin slår derfor igennem inden for et minut.
const CACHE_MS = 60_000;
const cache = new Map<string, { ai: OrgAi; expiresAt: number }>();

// Kaster, hvis konfigurationen ikke kan hentes, eller den gemte nøgle ikke kan dekrypteres: hellere en synlig fejl end
// stille at bruge platformens nøgle til en organisation, der har valgt at betale selv.
export async function aiForOrg(orgId: string | null): Promise<OrgAi> {
  if (!orgId) return { client: anthropic(), model: DEFAULT_MODEL, maxTokens: undefined, keySource: "platform" };
  const cached = cache.get(orgId);
  if (cached && cached.expiresAt > Date.now()) return cached.ai;

  const config = await getAiConfig(orgId);
  const ai: OrgAi = config.apiKey
    ? { client: new Anthropic({ apiKey: config.apiKey }), model: config.model ?? DEFAULT_MODEL, maxTokens: config.maxTokens, keySource: "org" }
    : // FALLBACK: organisationen har ingen egen nøgle, så platformens nøgle bruges, også til en dyrere model, den har valgt.
      { client: anthropic(), model: config.model ?? DEFAULT_MODEL, maxTokens: config.maxTokens, keySource: "platform" };
  cache.set(orgId, { ai, expiresAt: Date.now() + CACHE_MS });
  return ai;
}

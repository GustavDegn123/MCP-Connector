import type Anthropic from "@anthropic-ai/sdk";
import { getAiConfig } from "../db/organizations.js";
import { anthropic, anthropicForKey } from "../lib/anthropic.js";
import { type AiTask, modelFor, modelParamsFor, TIER_LABELS, tierFor } from "./model-config.js";

// Claude-klienten til en opgave for en organisation, til chatten og agenterne. Modellen vælges af platformen ud fra
// opgavetypen (services/model-config.ts); organisationens AI-konfiguration bestemmer kun nøglen og chattens max tokens.

export interface TaskAi {
  client: Anthropic;
  model: string;
  // Sendes med i hvert kald (fx thinking-indstillingen for Sonnet).
  params: Partial<Anthropic.MessageCreateParamsNonStreaming>;
  // undefined: kalderen bruger sin egen grænse.
  maxTokens: number | undefined;
  // "org": organisationens egen Anthropic-nøgle (de betaler). "platform": vores nøgle (ANTHROPIC_INTERNAL_API_KEY; vi betaler).
  keySource: "org" | "platform";
}

// Opgaven kræver en dyrere model end platformens nøgle dækker. Intet kald er sendt.
export class OrgKeyRequiredError extends Error {
  constructor(readonly task: AiTask) {
    super(
      `Denne AI-opgave (${task}) bruger ${TIER_LABELS[tierFor(task)]} og kræver, at organisationen har tilføjet sin egen ` +
        "Anthropic API-nøgle under Indstillinger → AI. Uden egen nøgle kører kun opgaver på Haiku.",
    );
    this.name = "OrgKeyRequiredError";
  }
}

interface OrgKey {
  client: Anthropic;
  maxTokens: number | undefined;
  keySource: "org" | "platform";
}

// En agentkørsel laver mange kald pr. organisation; nøglen slås op højst én gang i minuttet pr. organisation.
// En ny nøgle i admin slår derfor igennem inden for et minut.
const CACHE_MS = 60_000;
const cache = new Map<string, { key: OrgKey; expiresAt: number }>();

// Kaster, hvis konfigurationen ikke kan hentes, eller den gemte nøgle ikke kan dekrypteres: hellere en synlig fejl end
// stille at bruge platformens nøgle til en organisation, der har valgt at betale selv.
async function orgKey(orgId: string | null): Promise<OrgKey> {
  if (!orgId) return { client: anthropic(), maxTokens: undefined, keySource: "platform" };
  const cached = cache.get(orgId);
  if (cached && cached.expiresAt > Date.now()) return cached.key;

  const config = await getAiConfig(orgId);
  const key: OrgKey = config.apiKey
    ? { client: anthropicForKey(config.apiKey), maxTokens: config.maxTokens, keySource: "org" }
    : // FALLBACK: organisationen har ingen egen nøgle, så platformens nøgle bruges – kun til Haiku-opgaver (se aiForTask).
      { client: anthropic(), maxTokens: config.maxTokens, keySource: "platform" };
  cache.set(orgId, { key, expiresAt: Date.now() + CACHE_MS });
  return key;
}

// Klient, model og parametre til opgaven. Kaster OrgKeyRequiredError for en Sonnet-opgave uden organisationens egen nøgle.
export async function aiForTask(orgId: string | null, task: AiTask): Promise<TaskAi> {
  const key = await orgKey(orgId);
  // Platformens nøgle betaler kun for Haiku; dyrere modeller kræver organisationens egen nøgle.
  if (key.keySource === "platform" && tierFor(task) !== "haiku") throw new OrgKeyRequiredError(task);
  return { ...key, model: modelFor(task), params: modelParamsFor(task) };
}

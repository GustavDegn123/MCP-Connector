import type Anthropic from "@anthropic-ai/sdk";
import { getAiMaxTokens } from "../db/organizations.js";
import { anthropic } from "../lib/anthropic.js";
import { type AiTask, modelFor, modelParamsFor } from "./model-config.js";

// Claude-klienten til en opgave for en organisation, til chatten og agenterne. Alle kald kører på platformens nøgle
// (ANTHROPIC_INTERNAL_API_KEY) og tæller i brugerens månedlige AI-budget (services/user-budget.ts); en nøgle, organisationen
// har gemt i AI-konfigurationen, bruges ikke. Modellen vælges af platformen ud fra opgavetypen (services/model-config.ts);
// organisationens AI-konfiguration bestemmer kun chattens max tokens.

export interface TaskAi {
  client: Anthropic;
  model: string;
  // Sendes med i hvert kald (fx thinking-indstillingen for Sonnet).
  params: Partial<Anthropic.MessageCreateParamsNonStreaming>;
  // undefined: kalderen bruger sin egen grænse.
  maxTokens: number | undefined;
  // Altid "platform": vores nøgle (vi betaler). Står i ai_usage_logs.key_source; ældre rækker kan have "org".
  keySource: "platform";
}

// En agentkørsel laver mange kald pr. organisation; konfigurationen slås op højst én gang i minuttet pr. organisation.
const CACHE_MS = 60_000;
const cache = new Map<string, { maxTokens: number | undefined; expiresAt: number }>();

async function orgMaxTokens(orgId: string | null): Promise<number | undefined> {
  if (!orgId) return undefined;
  const cached = cache.get(orgId);
  if (cached && cached.expiresAt > Date.now()) return cached.maxTokens;
  const maxTokens = await getAiMaxTokens(orgId);
  cache.set(orgId, { maxTokens, expiresAt: Date.now() + CACHE_MS });
  return maxTokens;
}

// Klient, model og parametre til opgaven, også Sonnet-opgaverne.
export async function aiForTask(orgId: string | null, task: AiTask): Promise<TaskAi> {
  return { client: anthropic(), maxTokens: await orgMaxTokens(orgId), keySource: "platform", model: modelFor(task), params: modelParamsFor(task) };
}

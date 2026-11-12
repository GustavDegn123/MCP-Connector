import type Anthropic from "@anthropic-ai/sdk";

// Platformen vælger modellen ud fra opgavetypen; organisationer kan ikke vælge model. Hver opgave hører til en tier:
// "haiku" kører også på platformens nøgle, "sonnet" kræver organisationens egen Anthropic-nøgle (services/ai.ts).

export const MODELS = {
  haiku: "claude-haiku-4-5",
  sonnet: "claude-sonnet-5-5",
} as const;

export type ModelTier = keyof typeof MODELS;

export const AI_TASKS = {
  // Web-chatten med tools (api/chat-tools.ts).
  chat: "haiku",
  // Samtaletitler (api/chat-tools.ts: generateTitle).
  title_generation: "haiku",
  // Mailens type og kundens svar på et tilbud (jobs/inbox-scan.ts: classifyEmail, classifyQuoteResponse).
  classification: "haiku",
  // Videresendelse af en henvendelse til rette sted; ingen kald endnu.
  routing: "haiku",
  // Udtræk af henvendelsens oplysninger fra mailen (jobs/inbox-scan.ts: parseLead).
  inbox_scan: "sonnet",
  // Vurdering af en henvendelse eller et svar i en tråd og tilbudslinjerne (jobs/process-lead.ts, jobs/lead-thread.ts).
  quote_generation: "sonnet",
  // Opfølgninger, påmindelser og svar til kunden (jobs/sales-pipeline.ts).
  email_draft: "sonnet",
  // Tungere analyser; ingen kald endnu.
  complex_analysis: "sonnet",
} as const satisfies Record<string, ModelTier>;

export type AiTask = keyof typeof AI_TASKS;

export const TIER_LABELS: Record<ModelTier, string> = { haiku: "Haiku", sonnet: "Sonnet" };

export function tierFor(task: AiTask): ModelTier {
  return AI_TASKS[task];
}

export function modelFor(task: AiTask): string {
  return MODELS[tierFor(task)];
}

// Ekstra parametre pr. model, som hvert kald sender med.
// Claude Sonnet 5.5 tænker som standard (adaptive thinking), og {type: "disabled"} afvises med 400. "between_tools" slår
// thinking fra, så JSON-svarene ikke æder max_tokens og bliver afkortet. SDK 0.128 kender endnu ikke værdien i sine typer,
// derfor castet.
const MODEL_PARAMS: Record<ModelTier, Partial<Anthropic.MessageCreateParamsNonStreaming>> = {
  haiku: {},
  sonnet: { thinking: { type: "between_tools" } as unknown as Anthropic.ThinkingConfigParam },
};

export function modelParamsFor(task: AiTask): Partial<Anthropic.MessageCreateParamsNonStreaming> {
  return MODEL_PARAMS[tierFor(task)];
}

// --- Priser (USD pr. million tokens, Anthropics listepriser) til services/usage-tracking.ts ---

export const MODEL_PRICES: Record<string, { input: number; output: number }> = {
  "claude-haiku-4-5": { input: 1, output: 5 },
  "claude-sonnet-5-5": { input: 2, output: 10 },
  "claude-opus-5-5": { input: 4, output: 20 },
};

// Prompt-cachen afregnes i forhold til input-prisen: læsning 0,1×, skrivning (5 minutters cache) 1,25×.
const CACHE_READ_FACTOR = 0.1;
const CACHE_WRITE_FACTOR = 1.25;

export interface TokenCounts {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

// Pris for ét kald, eller null for en model uden kendt pris. Svarets model-ID kan være et dateret snapshot
// (fx "claude-haiku-4-5-20251001"), så prisen findes på præfiks.
export function costUsd(model: string, tokens: TokenCounts): number | null {
  const price = Object.entries(MODEL_PRICES).find(([id]) => model === id || model.startsWith(`${id}-`))?.[1];
  if (!price) return null;
  const input =
    tokens.inputTokens + tokens.cacheReadTokens * CACHE_READ_FACTOR + tokens.cacheCreationTokens * CACHE_WRITE_FACTOR;
  return Math.round(((input * price.input + tokens.outputTokens * price.output) / 1_000_000) * 1e6) / 1e6;
}

import type Anthropic from "@anthropic-ai/sdk";

// Platformen vælger modellen ud fra opgavetypen; organisationer kan ikke vælge model. Hver opgave hører til en tier:
// "haiku" kører også på platformens nøgle, "sonnet" kræver organisationens egen Anthropic-nøgle (services/ai.ts).

export const MODELS = {
  haiku: "claude-haiku-5-5",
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
// Claude Haiku 5.5 tænker som standard (adaptive thinking, effort medium), og thinking tæller med i max_tokens: klassificeringen
// (200-300 tokens) og titlerne (20 tokens) ville løbe tør, før svaret kommer. {type: "disabled"} er tilladt på Haiku 5.5 ved
// standard-effort og giver samme opførsel som Haiku 4.5, der ikke tænkte.
// Claude Sonnet 5.5 tænker som standard (adaptive thinking), og {type: "disabled"} afvises med 400. "between_tools" slår
// thinking fra, så JSON-svarene ikke æder max_tokens og bliver afkortet. SDK 0.128 kender endnu ikke værdien i sine typer,
// derfor castet.
const MODEL_PARAMS: Record<ModelTier, Partial<Anthropic.MessageCreateParamsNonStreaming>> = {
  haiku: { thinking: { type: "disabled" } },
  sonnet: { thinking: { type: "between_tools" } as unknown as Anthropic.ThinkingConfigParam },
};

export function modelParamsFor(task: AiTask): Partial<Anthropic.MessageCreateParamsNonStreaming> {
  return MODEL_PARAMS[tierFor(task)];
}

// --- Priser (USD pr. million tokens, Anthropics listepriser) til services/usage-tracking.ts ---

// cacheRead er prisen for tokens læst fra prompt-cachen; den er ikke den samme brøkdel af input-prisen for alle modeller
// (Haiku 0,1×, Sonnet 5.5 og Opus 5.5 0,05×). Haiku 4.5 beholdes, så ældre logs stadig prissættes rigtigt.
// Haiku 5.5's pris gælder prompts op til 100K tokens (længere: $0.50 / $2.50); chattens prompts ligger langt under.
export const MODEL_PRICES: Record<string, { input: number; output: number; cacheRead: number }> = {
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01 },
  "claude-haiku-4-5": { input: 1, output: 5, cacheRead: 0.1 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
};

// Skrivning til prompt-cachen (5 minutters cache) afregnes til 1,25× input-prisen.
const CACHE_WRITE_FACTOR = 1.25;

export interface TokenCounts {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

// Pris for ét kald, eller null for en model uden kendt pris. Svarets model-ID kan være et dateret snapshot
// (fx "claude-haiku-4-5-20251001"), så prisen findes på præfiks.
//
// Eksempler (USD):
//   Haiku 5.5, 1.000.000 input + 200.000 output:                    1 × 0,10 + 0,2 × 0,50            = 0,20
//   Haiku 4.5, samme kald:                                           1 × 1    + 0,2 × 5               = 2,00
//   Haiku 5.5 chat-runde, 2.000 input + 30.000 cache-læst + 500 out: (2000×0,10 + 30000×0,01 + 500×0,50) / 1e6 = 0,00075
//   Sonnet 5.5, 10.000 cache-læst + 1.000 cache-skrevet:             (10000×0,10 + 1000×1,25×2) / 1e6           = 0,0035
export function costUsd(model: string, tokens: TokenCounts): number | null {
  const price = Object.entries(MODEL_PRICES).find(([id]) => model === id || model.startsWith(`${id}-`))?.[1];
  if (!price) return null;
  const usd =
    (tokens.inputTokens * price.input +
      tokens.cacheReadTokens * price.cacheRead +
      tokens.cacheCreationTokens * price.input * CACHE_WRITE_FACTOR +
      tokens.outputTokens * price.output) /
    1_000_000;
  return Math.round(usd * 1e6) / 1e6;
}

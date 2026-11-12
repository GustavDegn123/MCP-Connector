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

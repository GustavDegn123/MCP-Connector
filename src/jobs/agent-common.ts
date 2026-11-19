import type Anthropic from "@anthropic-ai/sdk";
import { logUsage } from "../db/usage.js";
import { aiForTask, type AiTask, assertUserBudget, logAiUsage } from "../services/index.js";

// Fælles for salgsagentens trin (jobs/inbox-scan.ts, process-lead.ts, sales-pipeline.ts): Claude-kaldet, der svarer med JSON,
// og konteksten til forbrugsloggen.

// Forbrugsloggens "tool" for alle salgsagentens kald.
const USAGE_ENTITY = "inbox-scan";

export interface EmailInput {
  fromName: string | null;
  fromEmail: string | null;
  subject: string | null;
  body: string;
}

// Til forbrugsloggen: postkassens ejer og organisation. signature er organisationens egen signatur (db/agent-settings.ts).
export interface AgentContext {
  orgId: string;
  userId: string;
  signature?: string | null;
}

// Organisationens egen signatur erstatter mailens afslutning ("Med venlig hilsen" og firmanavnet); uden signatur er mailen uændret.
export function withSignature(body: string, signature: string | null | undefined): string {
  if (!signature?.trim()) return body;
  const end = body.lastIndexOf("Med venlig hilsen");
  return `${(end >= 0 ? body.slice(0, end) : body).trimEnd()}\n\n${signature.trim()}`;
}

// Svar-præfikser på dansk, engelsk og tysk (Re:, SV:, AW:, VS:), også gentaget ("Re: SV: …").
const REPLY_PREFIX = /^\s*(re|sv|aw|vs|antw)\s*:/i;
export const isReply = (subject: string | null) => REPLY_PREFIX.test(subject ?? "");

// Sender prompten og returnerer det JSON-objekt, svaret indeholder (Claude kan pakke det i tekst eller en kodeblok).
// task afgør modellen (services/model-config.ts). Kaster UserBudgetExceededError uden at kalde Claude, hvis postkassens ejer
// har brugt sit månedlige AI-budget.
export async function askForJson(task: AiTask, prompt: string, maxTokens: number, ctx: AgentContext): Promise<unknown> {
  // Altid platformens nøgle (services/ai.ts).
  const { client, model, params, keySource } = await aiForTask(ctx.orgId, task);
  await assertUserBudget(ctx.userId, ctx.orgId);
  const started = Date.now();
  const response = await client.messages.create(
    { ...params, model, max_tokens: maxTokens, messages: [{ role: "user", content: prompt }] },
    { timeout: 30_000 },
  );
  // Token-tracking (ai_usage_logs): et baggrundsjob, der kører på postkassens ejers vegne, så forbruget tæller i ejerens
  // AI-budget (services/user-budget.ts). Kaster aldrig.
  void logAiUsage({ orgId: ctx.orgId, userEmail: ctx.userId, task, keySource, response, durationMs: Date.now() - started });
  void logUsage(ctx.userId, ctx.orgId, USAGE_ENTITY, response.model, response.usage.input_tokens, response.usage.output_tokens);
  const text = response.content.find((b): b is Anthropic.TextBlock => b.type === "text")?.text ?? "";
  const json = text.match(/\{[\s\S]*\}/)?.[0];
  if (!json) throw new Error(`Claude svarede ikke med JSON: ${text.slice(0, 200)}`);
  return JSON.parse(json);
}

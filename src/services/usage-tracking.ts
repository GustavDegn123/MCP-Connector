import type Anthropic from "@anthropic-ai/sdk";
import { supabase } from "../db/supabase.js";
import { getUserByEmail } from "../db/users.js";
import { logWarning } from "../lib/log.js";
import { type AiTask, costUsd } from "./model-config.js";

// Token-tracking pr. Anthropic API-kald i ai_usage_logs (supabase/029_ai_usage_logs.sql), til platform admins AI Usage-side.
// Som audit-loggen (db/audit.ts) skrives rækkerne kun server-side, og en fejl må aldrig ramme kaldet: logAiUsage kaster aldrig.

export interface AiUsageParams {
  orgId: string | null;
  // Brugerens email (som i resten af koden); null for baggrundsjobs.
  userEmail: string | null;
  task: AiTask;
  keySource: "platform" | "org";
  // Anthropics svar: det faktiske model-ID og usage.
  response: Pick<Anthropic.Message, "model" | "usage">;
  durationMs?: number;
}

// email → users.id. Id'er ændres ikke, så opslaget gemmes for processens levetid (også "ingen bruger").
const userIds = new Map<string, string | null>();

export async function userIdFor(email: string): Promise<string | null> {
  const known = userIds.get(email);
  if (known !== undefined) return known;
  const id = (await getUserByEmail(email))?.id ?? null;
  userIds.set(email, id);
  return id;
}

export async function logAiUsage({ orgId, userEmail, task, keySource, response, durationMs }: AiUsageParams): Promise<void> {
  try {
    // org_id er påkrævet; kald uden organisation (fx en platform admin uden org i chatten) kan ikke knyttes til en kunde.
    if (!orgId) {
      console.warn(`[AI usage] ${task}-kald uden organisation logges ikke (${response.model})`);
      return;
    }
    const { usage } = response;
    const tokens = {
      inputTokens: usage.input_tokens,
      outputTokens: usage.output_tokens,
      cacheReadTokens: usage.cache_read_input_tokens ?? 0,
      cacheCreationTokens: usage.cache_creation_input_tokens ?? 0,
    };
    const cost = costUsd(response.model, tokens);
    if (cost === null) console.warn(`[AI usage] Ingen pris for modellen ${response.model}; cost_usd gemmes som null`);
    const { error } = await supabase()
      .from("ai_usage_logs")
      .insert({
        org_id: orgId,
        user_id: userEmail ? await userIdFor(userEmail) : null,
        task_type: task,
        model: response.model,
        input_tokens: tokens.inputTokens,
        output_tokens: tokens.outputTokens,
        cache_read_tokens: tokens.cacheReadTokens,
        cache_creation_tokens: tokens.cacheCreationTokens,
        cost_usd: cost,
        duration_ms: durationMs === undefined ? null : Math.round(durationMs),
        key_source: keySource,
      });
    if (error) console.error(`[AI usage] Kunne ikke logge forbrug: ${error.message}`);
  } catch (err) {
    logWarning("[AI usage] Kunne ikke logge forbrug", err);
  }
}

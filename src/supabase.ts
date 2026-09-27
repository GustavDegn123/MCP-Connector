import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { requireEnv } from "./env.js";

// Fase 1: kun én bruger.
export const DEFAULT_USER_ID = "gustav";

export type Provider = "outlook";

export interface OAuthTokens {
  userId: string;
  provider: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: Date;
}

interface OAuthTokenRow {
  user_id: string;
  provider: string;
  access_token: string;
  refresh_token: string;
  expires_at: string;
}

let client: SupabaseClient | undefined;

// Oprettes først ved brug, så serveren kan starte (fx /health) uden Supabase-nøgle.
function supabase(): SupabaseClient {
  client ??= createClient(requireEnv("SUPABASE_URL"), requireEnv("SUPABASE_SERVICE_KEY"), {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return client;
}

export async function getTokens(userId: string, provider: string): Promise<OAuthTokens | null> {
  const { data, error } = await supabase()
    .from("oauth_tokens")
    .select("user_id, provider, access_token, refresh_token, expires_at")
    .eq("user_id", userId)
    .eq("provider", provider)
    .maybeSingle<OAuthTokenRow>();

  if (error) throw new Error(`Kunne ikke hente tokens: ${error.message}`);
  if (!data) return null;

  return {
    userId: data.user_id,
    provider: data.provider,
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: new Date(data.expires_at),
  };
}

export async function upsertTokens(
  userId: string,
  provider: string,
  accessToken: string,
  refreshToken: string,
  expiresAt: Date,
): Promise<void> {
  const { error } = await supabase()
    .from("oauth_tokens")
    .upsert(
      {
        user_id: userId,
        provider,
        access_token: accessToken,
        refresh_token: refreshToken,
        expires_at: expiresAt.toISOString(),
      },
      { onConflict: "user_id,provider" },
    );

  if (error) throw new Error(`Kunne ikke gemme tokens: ${error.message}`);
}

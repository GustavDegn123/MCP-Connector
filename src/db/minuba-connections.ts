import { supabase } from "./supabase.js";

// Minuba-forbindelser (public.minuba_connections), én pr. bruger (user_id er brugerens email). ApiKey og AuthKey er krypteret
// (se connectors/minuba/auth.ts); denne fil ser kun ciphertext. Begge null betyder demo mode.

export interface MinubaConnectionRow {
  userId: string;
  apiKey: string | null;
  authKey: string | null;
  companyName: string | null;
}

export async function getMinubaConnection(userId: string): Promise<MinubaConnectionRow | null> {
  const { data, error } = await supabase().from("minuba_connections").select("user_id, api_key, auth_key, company_name").eq("user_id", userId).maybeSingle();
  if (error) throw new Error(`Kunne ikke hente Minuba-forbindelse: ${error.message}`);
  if (!data) return null;
  return { userId: data.user_id, apiKey: data.api_key ?? null, authKey: data.auth_key ?? null, companyName: data.company_name ?? null };
}

export async function upsertMinubaConnection(row: MinubaConnectionRow): Promise<void> {
  const { error } = await supabase()
    .from("minuba_connections")
    .upsert({ user_id: row.userId, api_key: row.apiKey, auth_key: row.authKey, company_name: row.companyName, updated_at: new Date().toISOString() }, { onConflict: "user_id" });
  if (error) throw new Error(`Kunne ikke gemme Minuba-forbindelse: ${error.message}`);
}

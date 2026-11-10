import { supabase } from "./supabase.js";

// Ordrestyring.dk-forbindelser (public.ordrestyring_connections), én pr. bruger (user_id er brugerens email). API-tokenet er
// krypteret (se connectors/ordrestyring/auth.ts); denne fil ser kun ciphertext. apiToken null betyder demo mode.

export interface OrdrestyringConnectionRow {
  userId: string;
  apiToken: string | null;
  companyName: string | null;
}

export async function getOrdrestyringConnection(userId: string): Promise<OrdrestyringConnectionRow | null> {
  const { data, error } = await supabase().from("ordrestyring_connections").select("user_id, api_token, company_name").eq("user_id", userId).maybeSingle();
  if (error) throw new Error(`Kunne ikke hente Ordrestyring-forbindelse: ${error.message}`);
  if (!data) return null;
  return { userId: data.user_id, apiToken: data.api_token ?? null, companyName: data.company_name ?? null };
}

export async function upsertOrdrestyringConnection(row: OrdrestyringConnectionRow): Promise<void> {
  const { error } = await supabase()
    .from("ordrestyring_connections")
    .upsert({ user_id: row.userId, api_token: row.apiToken, company_name: row.companyName, updated_at: new Date().toISOString() }, { onConflict: "user_id" });
  if (error) throw new Error(`Kunne ikke gemme Ordrestyring-forbindelse: ${error.message}`);
}

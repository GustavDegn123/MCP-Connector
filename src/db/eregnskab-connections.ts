import { supabase } from "./supabase.js";

// e-Regnskab-forbindelser (public.eregnskab_connections), én pr. bruger (user_id er brugerens email). API-nøglen er krypteret
// (se connectors/eregnskab/auth.ts); denne fil ser kun ciphertext. apiKey null betyder demo mode.

export interface EregnskabConnectionRow {
  userId: string;
  apiKey: string | null;
  companyName: string | null;
}

export async function getEregnskabConnection(userId: string): Promise<EregnskabConnectionRow | null> {
  const { data, error } = await supabase().from("eregnskab_connections").select("user_id, api_key, company_name").eq("user_id", userId).maybeSingle();
  if (error) throw new Error(`Kunne ikke hente e-Regnskab-forbindelse: ${error.message}`);
  if (!data) return null;
  return { userId: data.user_id, apiKey: data.api_key ?? null, companyName: data.company_name ?? null };
}

export async function upsertEregnskabConnection(row: EregnskabConnectionRow): Promise<void> {
  const { error } = await supabase()
    .from("eregnskab_connections")
    .upsert({ user_id: row.userId, api_key: row.apiKey, company_name: row.companyName, updated_at: new Date().toISOString() }, { onConflict: "user_id" });
  if (error) throw new Error(`Kunne ikke gemme e-Regnskab-forbindelse: ${error.message}`);
}

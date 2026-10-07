import { supabase } from "./supabase.js";

export const MAX_FEEDBACK_CHARS = 5000;

// Tabellen oprettes af supabase/008_feedback.sql.
export async function saveFeedback(userEmail: string, orgId: string | null, message: string): Promise<void> {
  const { error } = await supabase().from("feedback").insert({ user_email: userEmail, org_id: orgId, message });
  if (error) throw new Error(`Kunne ikke gemme feedback: ${error.message}`);
}

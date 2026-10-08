import { createClient, isAuthApiError } from "@supabase/supabase-js";
import { requireEnv } from "../lib/env.js";
import { normalizeEmail } from "../db/users.js";

// Login-koder til MCP-login sendes og verificeres af Supabase Auth. auth.users bruges kun til selve
// koden – adgang afgøres stadig af vores egen users-tabel (hasAccess), før en kode sendes.

// Ny klient pr. kald: verifyOtp gemmer brugerens session i klienten, og den må hverken deles mellem
// requests eller blandes med service-klienten i db/supabase.ts.
function authClient() {
  return createClient(requireEnv("SUPABASE_URL"), requireEnv("SUPABASE_SERVICE_KEY"), {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

export type SendCodeResult = { ok: true } | { ok: false; reason: "rate_limited" | "failed" };

export async function sendLoginCode(email: string): Promise<SendCodeResult> {
  // shouldCreateUser: brugeren findes typisk kun i vores users-tabel, ikke i auth.users endnu.
  const { error } = await authClient().auth.signInWithOtp({ email: normalizeEmail(email), options: { shouldCreateUser: true } });
  if (!error) return { ok: true };
  console.error("Supabase OTP kunne ikke sendes:", error.message);
  return { ok: false, reason: isAuthApiError(error) && error.status === 429 ? "rate_limited" : "failed" };
}

// true hvis koden passer til emailen og ikke er udløbet; Supabase gør koden ubrugelig efter brug.
export async function verifyLoginCode(email: string, code: string): Promise<boolean> {
  const { data, error } = await authClient().auth.verifyOtp({ email: normalizeEmail(email), token: code, type: "email" });
  if (error) return false;
  return normalizeEmail(data.user?.email ?? "") === normalizeEmail(email);
}

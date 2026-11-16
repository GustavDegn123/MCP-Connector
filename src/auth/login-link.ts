import { randomUUID } from "node:crypto";
import { SERVER_URL } from "../lib/env.js";
import { supabase } from "../db/supabase.js";
import { normalizeEmail } from "../db/users.js";
import { hashToken } from "./magic-link.js";

// Engangslinks til login i web-appen (public.magic_link_tokens, supabase/031_login_tokens.sql).
// Invitationer bruger stadig magic_links og /auth/magic (magic-link.ts).

export const LOGIN_LINK_TTL_MS = 15 * 60 * 1000;

// Gemmer kun hashen af tokenet og returnerer linket til /auth/verify.
export async function createLoginLink(email: string): Promise<string> {
  const token = randomUUID();
  const { error } = await supabase()
    .from("magic_link_tokens")
    .insert({
      token_hash: hashToken(token),
      email: normalizeEmail(email),
      used: false,
      expires_at: new Date(Date.now() + LOGIN_LINK_TTL_MS).toISOString(),
    });
  if (error) throw new Error(`Kunne ikke gemme login-link: ${error.message}`);

  const url = new URL("/auth/verify", SERVER_URL);
  url.searchParams.set("token", token);
  return url.href;
}

// Atomisk: kun det første kald, der markerer et ubrugt og ikke-udløbet token som brugt, får emailen tilbage.
export async function consumeLoginLink(token: string): Promise<string | null> {
  const { data, error } = await supabase()
    .from("magic_link_tokens")
    .update({ used: true })
    .eq("token_hash", hashToken(token))
    .eq("used", false)
    .gt("expires_at", new Date().toISOString())
    .select("email");
  if (error) throw new Error(`Kunne ikke verificere login-link: ${error.message}`);
  const email = data?.[0]?.email;
  return typeof email === "string" ? email : null;
}

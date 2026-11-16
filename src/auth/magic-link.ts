import { createHash, randomUUID } from "node:crypto";
import { SERVER_URL } from "../lib/env.js";
import { supabase } from "../db/supabase.js";
import { normalizeEmail } from "../db/users.js";
import type { MagicLinkType } from "../lib/email.js";

export type { MagicLinkType };

const TTL_MS: Record<MagicLinkType, number> = {
  login: 15 * 60 * 1000,
  invite: 24 * 60 * 60 * 1000,
};

// Kun en hash af tokenet gemmes, så et læk af magic_links-tabellen ikke giver brugbare login-links.
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export async function createMagicLink(email: string, type: MagicLinkType): Promise<string> {
  const token = randomUUID();
  const { error } = await supabase()
    .from("magic_links")
    .insert({
      token: hashToken(token),
      email: normalizeEmail(email),
      type,
      expires_at: new Date(Date.now() + TTL_MS[type]).toISOString(),
      used: false,
    });
  if (error) throw new Error(`Kunne ikke gemme magic link: ${error.message}`);

  const url = new URL("/auth/magic", SERVER_URL);
  url.searchParams.set("token", token);
  return url.href;
}

// Atomisk: kun den første, der markerer tokenet som brugt, får email og type tilbage.
export async function verifyMagicLink(token: string): Promise<{ email: string; type: MagicLinkType } | null> {
  const { data, error } = await supabase()
    .from("magic_links")
    .update({ used: true })
    .eq("token", hashToken(token))
    .not("used", "is", true)
    .gt("expires_at", new Date().toISOString())
    .select("email, type");
  if (error) throw new Error(`Kunne ikke verificere magic link: ${error.message}`);

  const row = data?.[0];
  if (!row) return null;
  return { email: row.email, type: row.type === "invite" ? "invite" : "login" };
}

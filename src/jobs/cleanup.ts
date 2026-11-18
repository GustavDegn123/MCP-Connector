import { supabase } from "../db/supabase.js";
import { errorMessage } from "../lib/log.js";

// Natlig oprydning (scheduler.ts, kl. 03): sletter udløbne login- og OAuth-rækker, som ellers bliver liggende for evigt.
// Hver tabel ryddes for sig, så en fejl i én ikke stopper de andre. Fejl logges pr. tabel; til sidst kastes én samlet fejl,
// så scheduler.ts kan sende den til Sentry og maile den.

export const CLEANUP_TABLES = ["mcp_tokens", "oauth_codes", "oauth_pending", "magic_links", "magic_link_tokens"] as const;

const log = (level: "log" | "error", message: string) => console[level](`${new Date().toISOString()} [Cleanup] ${message}`);

export async function cleanupExpiredData(): Promise<void> {
  const now = new Date().toISOString();
  const failures: string[] = [];
  for (const table of CLEANUP_TABLES) {
    try {
      const { count, error } = await supabase().from(table).delete({ count: "exact" }).lt("expires_at", now);
      if (error) throw new Error(error.message);
      if (count) log("log", `${table}: ${count} udløbne rækker slettet`);
    } catch (err) {
      log("error", `${table}: oprydning fejlede: ${errorMessage(err)}`);
      failures.push(`${table}: ${errorMessage(err)}`);
    }
  }
  if (failures.length > 0) throw new Error(`Oprydning fejlede for ${failures.length} tabel(ler): ${failures.join("; ")}`);
}

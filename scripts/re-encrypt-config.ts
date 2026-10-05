// Re-krypterer alle hemmeligheder i databasen fra en gammel SQL_ENCRYPTION_KEY til den nuværende.
// Bruges når nøglen i produktion ikke matcher den, data blev krypteret med ("Unsupported state or unable to authenticate data").
//
// Kør (tør-kørsel, ændrer intet):
//   SQL_ENCRYPTION_KEY=<ny nøgle> OLD_ENCRYPTION_KEY=<gammel nøgle> npx tsx scripts/re-encrypt-config.ts
// Skriv ændringerne:
//   ... npx tsx scripts/re-encrypt-config.ts --write
// Den gamle nøgle kan også gives som --old-key <nøgle>, men så havner den i shell-historikken.
//
// Værdier, der allerede kan dekrypteres med den nye nøgle, springes over, så scriptet kan køres flere gange.
// SQL_ENCRYPTION_KEY sat i shellen vinder over .env (process.loadEnvFile overskriver ikke eksisterende variabler).

import { decryptSecret, encryptSecret } from "../src/lib/encryption.js";
import { requireEnv } from "../src/lib/env.js";
import { supabase } from "../src/db/supabase.js";

function argValue(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

const newKey = requireEnv("SQL_ENCRYPTION_KEY");
const oldKey = process.env.OLD_ENCRYPTION_KEY || argValue("--old-key");
const write = process.argv.includes("--write");

if (!oldKey) {
  console.error("Angiv den gamle nøgle med OLD_ENCRYPTION_KEY=... eller --old-key <nøgle>.");
  process.exit(1);
}
if (oldKey === newKey) {
  console.error("Den gamle og den nye nøgle er ens – der er intet at re-kryptere.");
  process.exit(1);
}

type Outcome = "ok" | "reencrypted" | "failed";
const counts: Record<Outcome, number> = { ok: 0, reencrypted: 0, failed: 0 };

function canDecrypt(value: string, key: string): boolean {
  try {
    decryptSecret(value, key);
    return true;
  } catch {
    return false;
  }
}

// Returnerer den nye ciphertext, eller null hvis værdien skal stå urørt.
function reencrypt(label: string, value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  if (canDecrypt(value, newKey)) {
    counts.ok++;
    return null;
  }
  if (!canDecrypt(value, oldKey!)) {
    counts.failed++;
    console.warn(`  ✗ ${label}: kan hverken dekrypteres med den nye eller den gamle nøgle – skal sættes igen manuelt.`);
    return null;
  }
  counts.reencrypted++;
  console.log(`  ↻ ${label}: re-krypteres`);
  return encryptSecret(decryptSecret(value, oldKey), newKey);
}

async function update(table: string, idColumn: string, id: string, values: Record<string, unknown>): Promise<void> {
  if (!write) return;
  const { error } = await supabase().from(table).update(values).eq(idColumn, id);
  if (error) throw new Error(`Kunne ikke opdatere ${table} ${id}: ${error.message}`);
}

// Tabeller der ikke findes endnu (fx economic_connections før migration 006), springes over.
async function rows(table: string, columns: string): Promise<Record<string, any>[]> {
  const { data, error } = await supabase().from(table).select(columns);
  if (error) {
    console.warn(`Springer ${table} over: ${error.message}`);
    return [];
  }
  return (data ?? []) as unknown as Record<string, any>[];
}

async function main(): Promise<void> {
  console.log(write ? "Skriver ændringer til databasen.\n" : "Tør-kørsel – intet ændres. Tilføj --write for at gemme.\n");

  console.log("organizations.ai_config.apiKey");
  for (const org of await rows("organizations", "id, name, ai_config")) {
    const config = org.ai_config;
    if (!config || typeof config !== "object") continue;
    const apiKey = reencrypt(`${org.name} (${org.id})`, config.apiKey);
    if (apiKey) await update("organizations", "id", org.id, { ai_config: { ...config, apiKey } });
  }

  console.log("org_connectors.config.password");
  for (const connector of await rows("org_connectors", "id, display_name, config")) {
    const config = connector.config;
    if (!config || typeof config !== "object") continue;
    const password = reencrypt(`${connector.display_name ?? "connector"} (${connector.id})`, config.password);
    if (password) await update("org_connectors", "id", connector.id, { config: { ...config, password } });
  }

  console.log("sql_connections.password");
  for (const row of await rows("sql_connections", "user_id, password")) {
    const password = reencrypt(row.user_id, row.password);
    if (password) await update("sql_connections", "user_id", row.user_id, { password });
  }

  console.log("economic_connections tokens");
  for (const row of await rows("economic_connections", "user_id, app_secret_token, agreement_grant_token")) {
    const values: Record<string, string> = {};
    const app = reencrypt(`${row.user_id} app_secret_token`, row.app_secret_token);
    const grant = reencrypt(`${row.user_id} agreement_grant_token`, row.agreement_grant_token);
    if (app) values.app_secret_token = app;
    if (grant) values.agreement_grant_token = grant;
    if (Object.keys(values).length) await update("economic_connections", "user_id", row.user_id, values);
  }

  console.log(
    `\nAllerede OK: ${counts.ok} · ${write ? "Re-krypteret" : "Ville blive re-krypteret"}: ${counts.reencrypted} · Kunne ikke dekrypteres: ${counts.failed}`,
  );
  if (counts.failed) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});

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
//
// OAuth-tokens (oauth_tokens, google_tokens, slack_tokens) fra før de blev krypteret ligger i klartekst; de krypteres med
// den nye nøgle. MCP-tokens (mcp_tokens) fra før hashingen ligger også i klartekst; de erstattes af deres SHA-256-hash
// (ingen nøgle; serveren slår op på både hash og klartekst, så kørslen kan ske mens den kører). Kun det kan gøres uden
// en gammel nøgle:
//   SQL_ENCRYPTION_KEY=<nøgle> npx tsx scripts/re-encrypt-config.ts --tokens-only [--write]
// SQL_ENCRYPTION_KEY sat i shellen vinder over .env (process.loadEnvFile overskriver ikke eksisterende variabler).

import { decryptSecret, encryptSecret, isEncryptedSecret, isSha256Hex, sha256Hex } from "../src/lib/encryption.js";
import { requireEnv } from "../src/lib/env.js";
import { supabase } from "../src/db/supabase.js";

function argValue(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

const newKey = requireEnv("SQL_ENCRYPTION_KEY");
const oldKey = process.env.OLD_ENCRYPTION_KEY || argValue("--old-key");
const write = process.argv.includes("--write");
const tokensOnly = process.argv.includes("--tokens-only");

if (!oldKey && !tokensOnly) {
  console.error("Angiv den gamle nøgle med OLD_ENCRYPTION_KEY=... eller --old-key <nøgle>.");
  process.exit(1);
}
if (oldKey && oldKey === newKey) {
  console.error("Den gamle og den nye nøgle er ens – der er intet at re-kryptere.");
  process.exit(1);
}

type Outcome = "ok" | "reencrypted" | "encrypted" | "hashed" | "failed";
const counts: Record<Outcome, number> = { ok: 0, reencrypted: 0, encrypted: 0, hashed: 0, failed: 0 };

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
  if (!oldKey || !canDecrypt(value, oldKey)) {
    counts.failed++;
    console.warn(`  ✗ ${label}: kan hverken dekrypteres med den nye eller den gamle nøgle – skal sættes igen manuelt.`);
    return null;
  }
  counts.reencrypted++;
  console.log(`  ↻ ${label}: re-krypteres`);
  return encryptSecret(decryptSecret(value, oldKey), newKey);
}

// OAuth-tokens: klartekst krypteres; krypterede værdier behandles som de øvrige hemmeligheder.
function encryptToken(label: string, value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  if (isEncryptedSecret(value)) return reencrypt(label, value);
  counts.encrypted++;
  console.log(`  🔒 ${label}: klartekst krypteres`);
  return encryptSecret(value, newKey);
}

// Opdaterer kun, hvis tokens stadig er de læste (en samtidig fornyelse i den kørende server vinder).
async function updateTokens(table: string, match: Record<string, string>, read: Record<string, string>, values: Record<string, string>): Promise<void> {
  if (!write || !Object.keys(values).length) return;
  let query = supabase().from(table).update(values);
  for (const [column, value] of Object.entries({ ...match, ...read })) query = query.eq(column, value);
  const { error } = await query;
  if (error) throw new Error(`Kunne ikke opdatere ${table} ${JSON.stringify(match)}: ${error.message}`);
}

async function encryptTokenTable(table: string, keyColumns: string[]): Promise<void> {
  console.log(`${table} tokens`);
  const tokenColumns = table === "slack_tokens" ? ["access_token"] : ["access_token", "refresh_token"];
  for (const row of await rows(table, [...keyColumns, ...tokenColumns].join(", "))) {
    const match = Object.fromEntries(keyColumns.map((column) => [column, row[column] as string]));
    const label = Object.values(match).join(" / ");
    const read: Record<string, string> = {};
    const values: Record<string, string> = {};
    for (const column of tokenColumns) {
      const next = encryptToken(`${label} ${column}`, row[column]);
      if (next) {
        read[column] = row[column];
        values[column] = next;
      }
    }
    await updateTokens(table, match, read, values);
  }
}

// MCP-tokens: klartekst-tokens erstattes af deres SHA-256-hash. Selve tokenet logges ikke, kun klient og bruger.
// Opdateringen matcher på klartekst-værdien, så et token, serveren har slettet i mellemtiden (rotation), bare springes over.
async function hashMcpTokens(): Promise<void> {
  console.log("mcp_tokens");
  for (const row of await rows("mcp_tokens", "token, client_id, user_id, expires_at")) {
    if (typeof row.token !== "string" || !row.token) continue;
    if (isSha256Hex(row.token)) {
      counts.ok++;
      continue;
    }
    counts.hashed++;
    const expired = Date.parse(row.expires_at) <= Date.now();
    if (!expired) console.log(`  #️⃣ ${row.user_id} (${row.client_id}): aktivt token hashes`);
    if (!write) continue;
    const { error } = await supabase().from("mcp_tokens").update({ token: sha256Hex(row.token) }).eq("token", row.token);
    if (error) throw new Error(`Kunne ikke hashe MCP-token for ${row.user_id}: ${error.message}`);
  }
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

  await encryptTokenTable("oauth_tokens", ["user_id", "provider"]);
  await encryptTokenTable("google_tokens", ["user_id"]);
  await encryptTokenTable("slack_tokens", ["user_id", "team_id"]);
  await hashMcpTokens();
  if (tokensOnly) return summary();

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

  summary();
}

function summary(): void {
  const verb = write ? "" : "Ville blive ";
  console.log(
    `\nAllerede OK: ${counts.ok} · ${verb}${write ? "Re-krypteret" : "re-krypteret"}: ${counts.reencrypted} · ${verb}${write ? "Krypteret" : "krypteret"} (klartekst): ${counts.encrypted} · ${verb}${write ? "Hashet" : "hashet"} (MCP): ${counts.hashed} · Kunne ikke dekrypteres: ${counts.failed}`,
  );
  if (counts.failed) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});

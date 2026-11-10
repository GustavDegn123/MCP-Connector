import { getMinubaConnection, upsertMinubaConnection } from "../../db/minuba-connections.js";
import { decryptSecret, encryptSecret } from "../../lib/encryption.js";
import { logWarning } from "../../lib/log.js";
import { MinubaClient } from "./client.js";
import { createDemoClient, DEMO_COMPANY_NAME } from "./mock-data.js";
import { MinubaApiError, type MinubaApi } from "./types.js";

// Minuba er en personlig connector med to nøgler: ApiKey (integrationens nøgle, fås hos integrationer@minuba.dk) og AuthKey
// (brugerens nøgle fra Administration → Brugere → Udvidede indstillinger). Begge gemmes krypteret i minuba_connections.
// Uden nøgler (eller med "demo") er forbindelsen i DEMO MODE: alle kald besvares af mock-data.ts med eksempeldata for en
// VVS-virksomhed, og intet sendes til Minuba. Er kun den ene nøgle udfyldt, afvises forbindelsen, så en glemt nøgle ikke
// stille ender i demo mode. Tools ser ingen forskel: begge tilstande giver en MinubaApi.
export const MINUBA_NOT_CONNECTED = "Ingen Minuba-forbindelse. Forbind Minuba via Forbindelser i indstillingerne, eller brug connect_service for at få et forbindelseslink.";

export interface MinubaKeys {
  apiKey: string | null;
  authKey: string | null;
}

const isEmpty = (key: string | null | undefined) => {
  const value = key?.trim();
  return !value || value.toLowerCase() === "demo";
};

// demo: ingen af nøglerne; live: begge; incomplete: kun den ene.
export function keyMode({ apiKey, authKey }: MinubaKeys): "demo" | "live" | "incomplete" {
  if (isEmpty(apiKey) && isEmpty(authKey)) return "demo";
  return isEmpty(apiKey) || isEmpty(authKey) ? "incomplete" : "live";
}

export const isDemoMode = (keys: MinubaKeys): boolean => keyMode(keys) !== "live";

export function createMinubaApi(keys: MinubaKeys): MinubaApi {
  return isDemoMode(keys) ? createDemoClient() : new MinubaClient(keys.apiKey!.trim(), keys.authKey!.trim());
}

// Klient for brugerens forbindelse, eller null uden forbindelse.
export async function getMinubaApi(userId: string): Promise<MinubaApi | null> {
  const row = await getMinubaConnection(userId);
  if (!row) return null;
  return createMinubaApi({ apiKey: row.apiKey ? decryptSecret(row.apiKey) : null, authKey: row.authKey ? decryptSecret(row.authKey) : null });
}

export interface MinubaTest {
  success: boolean;
  demo: boolean;
  message: string;
  companyName?: string;
}

// Et kald på én ordre viser, at nøglerne virker. I demo mode svarer eksempelfirmaet.
export async function testMinubaKeys(keys: MinubaKeys): Promise<MinubaTest> {
  const mode = keyMode(keys);
  if (mode === "demo") return { success: true, demo: true, message: "Demo mode aktiv — forbundet med eksempeldata", companyName: DEMO_COMPANY_NAME };
  if (mode === "incomplete") return { success: false, demo: false, message: "Udfyld både ApiKey og AuthKey, eller lad begge felter være tomme for demo mode." };
  try {
    await new MinubaClient(keys.apiKey!.trim(), keys.authKey!.trim()).verify();
    return { success: true, demo: false, message: "Forbundet til Minuba", companyName: "Minuba" };
  } catch (err) {
    logWarning("Minuba-nøglerne kunne ikke testes", err);
    if (err instanceof MinubaApiError && (err.status === 401 || err.status === 403)) {
      return { success: false, demo: false, message: "Minuba afviste nøglerne. Tjek at både ApiKey og AuthKey er kopieret korrekt." };
    }
    return { success: false, demo: false, message: err instanceof Error ? err.message : String(err) };
  }
}

// Testes før de gemmes, så forkerte nøgler aldrig overskriver en virkende forbindelse.
export async function saveMinubaConnection(userId: string, keys: MinubaKeys): Promise<MinubaTest> {
  const test = await testMinubaKeys(keys);
  if (!test.success) return test;
  const live = !test.demo;
  await upsertMinubaConnection({
    userId,
    apiKey: live ? encryptSecret(keys.apiKey!.trim()) : null,
    authKey: live ? encryptSecret(keys.authKey!.trim()) : null,
    companyName: test.companyName ?? null,
  });
  return test;
}

// Kører fn med brugerens klient; kaster MINUBA_NOT_CONNECTED uden forbindelse og oversætter API-fejl.
export async function withMinubaApi(userId: string, fn: (client: MinubaApi) => Promise<string>): Promise<string> {
  const client = await getMinubaApi(userId);
  if (!client) throw new Error(MINUBA_NOT_CONNECTED);
  try {
    return await fn(client);
  } catch (err) {
    throw minubaError(err);
  }
}

// Oversætter API-fejl til beskeder, brugeren kan handle på; andre fejl returneres uændret.
export function minubaError(err: unknown): unknown {
  if (!(err instanceof MinubaApiError)) return err;
  if (err.status === 401 || err.status === 403) return new Error(`Minuba afviste nøglerne eller handlingen: ${err.message}`);
  if (err.status === 404) return new Error(`Minuba fandt det ikke: ${err.message}`);
  if (err.status === 400 || err.status === 422) return new Error(`Minuba afviste anmodningen: ${err.message}`);
  if (err.status === 429) return new Error("Minuba begrænser antallet af kald. Prøv igen om lidt.");
  return new Error(`Minuba-fejl (${err.status}): ${err.message}`);
}

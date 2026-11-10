import { getOrdrestyringConnection, upsertOrdrestyringConnection } from "../../db/ordrestyring-connections.js";
import { decryptSecret, encryptSecret } from "../../lib/encryption.js";
import { logWarning } from "../../lib/log.js";
import { OrdrestyringClient } from "./client.js";
import { createDemoClient, DEMO_COMPANY_NAME } from "./mock-data.js";
import { OrdrestyringApiError, type OrdrestyringApi } from "./types.js";

// Ordrestyring.dk er en personlig connector: brugeren indsætter et API-token fra sin Ordrestyring-konto, som sendes som
// "Authorization: Bearer". Tokenet gemmes krypteret i ordrestyring_connections. Uden token (eller med tokenet "demo") er
// forbindelsen i DEMO MODE: alle kald besvares af mock-data.ts med eksempeldata for en tømrervirksomhed, og intet sendes til
// Ordrestyring. Tools ser ingen forskel: begge tilstande giver en OrdrestyringApi.
export const ORDRESTYRING_NOT_CONNECTED = "Ingen Ordrestyring-forbindelse. Forbind Ordrestyring.dk via Forbindelser i indstillingerne, eller brug connect_service for at få et forbindelseslink.";

// Intet token, et tomt token eller "demo" betyder demo mode.
export const isDemoMode = (apiToken: string | null | undefined): boolean => {
  const token = apiToken?.trim();
  return !token || token.toLowerCase() === "demo";
};

export function createOrdrestyringClient(apiToken: string | null): OrdrestyringApi {
  return isDemoMode(apiToken) ? createDemoClient() : new OrdrestyringClient(apiToken!.trim());
}

// Klient for brugerens forbindelse, eller null uden forbindelse.
export async function getOrdrestyringClient(userId: string): Promise<OrdrestyringApi | null> {
  const row = await getOrdrestyringConnection(userId);
  if (!row) return null;
  return createOrdrestyringClient(row.apiToken ? decryptSecret(row.apiToken) : null);
}

export interface OrdrestyringTest {
  success: boolean;
  demo: boolean;
  message: string;
  companyName?: string;
}

// Et kald på én sag viser, at tokenet virker. I demo mode svarer eksempelfirmaet.
export async function testOrdrestyringToken(apiToken: string | null): Promise<OrdrestyringTest> {
  if (isDemoMode(apiToken)) return { success: true, demo: true, message: "Demo mode aktiv — forbundet med eksempeldata", companyName: DEMO_COMPANY_NAME };
  try {
    await new OrdrestyringClient(apiToken!.trim()).verify();
    return { success: true, demo: false, message: "Forbundet til Ordrestyring.dk", companyName: "Ordrestyring.dk" };
  } catch (err) {
    logWarning("Ordrestyring-tokenet kunne ikke testes", err);
    if (err instanceof OrdrestyringApiError && (err.status === 401 || err.status === 403)) {
      return { success: false, demo: false, message: "Ordrestyring afviste API-tokenet. Tjek at det er kopieret korrekt." };
    }
    return { success: false, demo: false, message: err instanceof Error ? err.message : String(err) };
  }
}

// Testes før det gemmes, så et forkert token aldrig overskriver en virkende forbindelse.
export async function saveOrdrestyringConnection(userId: string, apiToken: string | null): Promise<OrdrestyringTest> {
  const test = await testOrdrestyringToken(apiToken);
  if (!test.success) return test;
  await upsertOrdrestyringConnection({ userId, apiToken: isDemoMode(apiToken) ? null : encryptSecret(apiToken!.trim()), companyName: test.companyName ?? null });
  return test;
}

// Kører fn med brugerens klient; kaster ORDRESTYRING_NOT_CONNECTED uden forbindelse og oversætter API-fejl.
export async function withOrdrestyringClient(userId: string, fn: (client: OrdrestyringApi) => Promise<string>): Promise<string> {
  const client = await getOrdrestyringClient(userId);
  if (!client) throw new Error(ORDRESTYRING_NOT_CONNECTED);
  try {
    return await fn(client);
  } catch (err) {
    throw ordrestyringError(err);
  }
}

// Oversætter API-fejl til beskeder, brugeren kan handle på; andre fejl returneres uændret.
export function ordrestyringError(err: unknown): unknown {
  if (!(err instanceof OrdrestyringApiError)) return err;
  if (err.status === 401 || err.status === 403) return new Error(`Ordrestyring afviste API-tokenet eller handlingen: ${err.message}`);
  if (err.status === 404) return new Error(`Ordrestyring fandt det ikke: ${err.message}`);
  if (err.status === 429) return new Error("Ordrestyring begrænser antallet af kald. Prøv igen om lidt.");
  if (err.status === 200) return new Error(`Ordrestyring afviste forespørgslen: ${err.message}`);
  return new Error(`Ordrestyring-fejl (${err.status}): ${err.message}`);
}

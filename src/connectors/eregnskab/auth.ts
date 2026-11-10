import { getEregnskabConnection, upsertEregnskabConnection } from "../../db/eregnskab-connections.js";
import { decryptSecret, encryptSecret } from "../../lib/encryption.js";
import { logWarning } from "../../lib/log.js";
import { createDemoClient, DEMO_COMPANY_NAME } from "./demo-data.js";
import { EregnskabApiError, type EregnskabClient, type Params } from "./types.js";
export { EregnskabApiError, type EregnskabClient, type Params } from "./types.js";

// e-Regnskab er en personlig connector: brugeren indsætter en API-nøgle fra sin e-Regnskab-konto, som sendes i headeren
// "ApiKey". Nøglen gemmes krypteret i eregnskab_connections. Uden nøgle er forbindelsen i DEMO MODE: alle kald besvares af
// demo-data.ts med eksempeldata for en håndværkervirksomhed, og intet sendes til e-Regnskab. Tools ser ingen forskel:
// begge tilstande giver en EregnskabClient.
export const EREGNSKAB_NOT_CONNECTED = "Ingen e-Regnskab-forbindelse. Forbind e-Regnskab via Forbindelser i indstillingerne, eller brug connect_service for at få et forbindelseslink.";
export const EREGNSKAB_API = "https://publicapi.e-regnskab.dk";
const REQUEST_TIMEOUT_MS = 15_000;

// Ingen (eller en tom) nøgle betyder demo mode.
export const isDemoMode = (apiKey: string | null | undefined): boolean => !apiKey?.trim();

export function eregnskabHeaders(apiKey: string, json: boolean): Record<string, string> {
  return { ApiKey: apiKey, Accept: "application/json, application/pdf", ...(json ? { "Content-Type": "application/json" } : {}) };
}

// Fejlsvar kan være { message }, ProblemDetails ({ title, detail, errors: { felt: [tekster] } }) eller ren tekst.
function errorText(body: unknown, fallback: string): string {
  if (typeof body === "string" && body.trim()) return body.trim().slice(0, 500);
  if (!body || typeof body !== "object") return fallback;
  const record = body as Record<string, unknown>;
  const main = [record.message, record.title, record.detail].find((v): v is string => typeof v === "string" && v.length > 0) ?? fallback;
  const errors = record.errors && typeof record.errors === "object" ? Object.entries(record.errors as Record<string, unknown>).map(([field, value]) => `${field}: ${[value].flat().join(", ")}`) : [];
  return errors.length ? `${main} ${errors.join("; ")}` : main;
}

interface RequestInit {
  method?: string;
  body?: unknown;
  params?: Params;
}

async function send(apiKey: string, path: string, { method = "GET", body, params }: RequestInit): Promise<Response> {
  const url = new URL(path, EREGNSKAB_API);
  for (const [key, value] of Object.entries(params ?? {})) if (value !== undefined) url.searchParams.set(key, String(value));
  const response = await fetch(url, {
    method,
    headers: eregnskabHeaders(apiKey, body !== undefined),
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Ikke JSON: teksten bruges som den er.
    }
    throw new EregnskabApiError(response.status, errorText(parsed, response.statusText || `HTTP ${response.status}`));
  }
  return response;
}

export async function eregnskabRequest<T>(apiKey: string, path: string, init: RequestInit = {}): Promise<T> {
  const response = await send(apiKey, path, init);
  if (response.status === 204) return undefined as T;
  const text = await response.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

export function createLiveClient(apiKey: string): EregnskabClient {
  return {
    demo: false,
    get: (path, params) => eregnskabRequest(apiKey, path, { params }),
    post: (path, body) => eregnskabRequest(apiKey, path, { method: "POST", body }),
    patch: (path, body) => eregnskabRequest(apiKey, path, { method: "PATCH", body }),
    getFile: async (path) => {
      const response = await send(apiKey, path, {});
      return { contentType: response.headers.get("content-type") ?? "application/octet-stream", data: Buffer.from(await response.arrayBuffer()) };
    },
  };
}

// scope holder demo-data adskilt pr. bruger, så det, én opretter i demoen, ikke ses af andre.
export function createEregnskabClient(apiKey: string | null, scope: string): EregnskabClient {
  return isDemoMode(apiKey) ? createDemoClient(scope) : createLiveClient(apiKey!.trim());
}

// Klient for brugerens forbindelse, eller null uden forbindelse.
export async function getEregnskabClient(userId: string): Promise<EregnskabClient | null> {
  const row = await getEregnskabConnection(userId);
  if (!row) return null;
  return createEregnskabClient(row.apiKey ? decryptSecret(row.apiKey) : null, userId);
}

export interface EregnskabTest {
  success: boolean;
  demo: boolean;
  message: string;
  companyName?: string;
}

interface CompanyInfo {
  companyName?: string;
  name?: string;
}

// Firmanavnet viser, at nøglen virker. I demo mode svarer eksempelfirmaet.
export async function testEregnskabKey(apiKey: string | null): Promise<EregnskabTest> {
  if (isDemoMode(apiKey)) return { success: true, demo: true, message: "Demo mode aktiv — forbundet med eksempeldata", companyName: DEMO_COMPANY_NAME };
  try {
    const info = await eregnskabRequest<CompanyInfo>(apiKey!.trim(), "/CompanyInfo/Standard");
    const companyName = info?.companyName ?? info?.name;
    return { success: true, demo: false, message: `Forbundet til ${companyName ?? "e-Regnskab"}`, companyName };
  } catch (err) {
    logWarning("e-Regnskab-nøglen kunne ikke testes", err);
    if (err instanceof EregnskabApiError && (err.status === 401 || err.status === 403)) {
      return { success: false, demo: false, message: "e-Regnskab afviste API-nøglen. Tjek at den er kopieret korrekt." };
    }
    return { success: false, demo: false, message: err instanceof Error ? err.message : String(err) };
  }
}

// Testes før den gemmes, så en forkert nøgle aldrig overskriver en virkende forbindelse.
export async function saveEregnskabConnection(userId: string, apiKey: string | null): Promise<EregnskabTest> {
  const test = await testEregnskabKey(apiKey);
  if (!test.success) return test;
  await upsertEregnskabConnection({ userId, apiKey: isDemoMode(apiKey) ? null : encryptSecret(apiKey!.trim()), companyName: test.companyName ?? null });
  return test;
}

// Kører fn med brugerens klient; kaster EREGNSKAB_NOT_CONNECTED uden forbindelse og oversætter API-fejl.
export async function withEregnskabClient(userId: string, fn: (client: EregnskabClient) => Promise<string>): Promise<string> {
  const client = await getEregnskabClient(userId);
  if (!client) throw new Error(EREGNSKAB_NOT_CONNECTED);
  try {
    return await fn(client);
  } catch (err) {
    throw eregnskabError(err);
  }
}

// Oversætter API-fejl til beskeder, brugeren kan handle på; andre fejl returneres uændret.
export function eregnskabError(err: unknown): unknown {
  if (!(err instanceof EregnskabApiError)) return err;
  if (err.status === 401 || err.status === 403) return new Error(`e-Regnskab afviste API-nøglen eller handlingen: ${err.message}`);
  if (err.status === 404) return new Error(`e-Regnskab fandt det ikke: ${err.message}`);
  if (err.status === 400 || err.status === 422) return new Error(`e-Regnskab afviste anmodningen: ${err.message}`);
  if (err.status === 429) return new Error("e-Regnskab begrænser antallet af kald. Prøv igen om lidt.");
  return new Error(`e-Regnskab-fejl (${err.status}): ${err.message}`);
}

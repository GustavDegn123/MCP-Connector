import { getEconomicConnection } from "../../db/supabase.js";
import { decryptSecret } from "../../lib/encryption.js";
export { encryptSecret } from "../../lib/encryption.js";

export const ECONOMIC_NOT_CONNECTED = "Ingen e-conomic-forbindelse. Forbind e-conomic med dine API-tokens via Forbindelser i topmenuen.";
const API = "https://restapi.e-conomic.com";
const REQUEST_TIMEOUT_MS = 15_000;
export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 1000;

export interface EconomicTokens {
  appSecretToken: string;
  agreementGrantToken: string;
}

// --- Tokens (economic_connections). e-conomic bruger ikke OAuth, så tokens udløber ikke og fornyes ikke ---

export async function getEconomicTokens(userId: string): Promise<EconomicTokens | null> {
  const row = await getEconomicConnection(userId);
  if (!row) return null;
  return {
    appSecretToken: decryptSecret(row.appSecretToken),
    agreementGrantToken: decryptSecret(row.agreementGrantToken),
  };
}

// --- API ---

export class EconomicApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "EconomicApiError";
  }
}

interface EconomicErrorBody {
  message?: string;
  errors?: unknown;
}

// Valideringsfejl (400) er enten en liste af tekster eller "annotated errors": { felt: { errors: [{ errorMessage }] } }, evt. indlejret.
function collectErrorMessages(errors: unknown, path = ""): string[] {
  if (typeof errors === "string") return [path ? `${path}: ${errors}` : errors];
  if (Array.isArray(errors)) return errors.flatMap((e) => collectErrorMessages(e, path));
  if (!errors || typeof errors !== "object") return [];

  const record = errors as Record<string, unknown>;
  if (typeof record.errorMessage === "string") {
    const field = typeof record.propertyName === "string" ? record.propertyName : path;
    return [field ? `${field}: ${record.errorMessage}` : record.errorMessage];
  }
  return Object.entries(record).flatMap(([key, value]) =>
    collectErrorMessages(value, key === "errors" || key === "items" ? path : path ? `${path}.${key}` : key),
  );
}

function errorMessage(body: EconomicErrorBody, fallback: string): string {
  const details = [...new Set(collectErrorMessages(body.errors))];
  const message = body.message ?? fallback;
  return details.length ? `${message} ${details.join("; ")}` : message;
}

export async function economicRequest<T>(
  tokens: EconomicTokens,
  path: string,
  init: { method?: string; body?: unknown; params?: Record<string, string | number | undefined> } = {},
): Promise<T> {
  const url = new URL(path, API);
  for (const [key, value] of Object.entries(init.params ?? {})) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  const response = await fetch(url, {
    method: init.method ?? "GET",
    headers: {
      "X-AppSecretToken": tokens.appSecretToken,
      "X-AgreementGrantToken": tokens.agreementGrantToken,
      Accept: "application/json",
      ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    const data = (await response.json().catch(() => ({}))) as EconomicErrorBody;
    throw new EconomicApiError(response.status, errorMessage(data, response.statusText));
  }
  return (await response.json()) as T;
}

// --- Pagination: ?skippages=0&pagesize=20, svaret er { collection, pagination } ---

export interface EconomicPagination {
  skipPages: number;
  pageSize: number;
  maxPageSizeAllowed: number;
  results: number;
  resultsWithoutFilter: number;
  firstPage?: string;
  nextPage?: string;
  lastPage?: string;
}

export interface EconomicPage<T> {
  collection: T[];
  pagination: EconomicPagination;
}

export interface PageOptions {
  pagesize?: number;
  skippages?: number;
  filter?: string;
  sort?: string;
}

// Værdier i filter-udtryk: e-conomic escaper specialtegn med $ foran (fx $ → $$, * → $*).
export function escapeFilterValue(value: string): string {
  return value.replace(/[$()*[\],]/g, (ch) => `$${ch}`);
}

export interface EconomicClient {
  get<T>(path: string, params?: Record<string, string | number | undefined>): Promise<T>;
  getPage<T>(path: string, options?: PageOptions): Promise<EconomicPage<T>>;
  post<T>(path: string, body: unknown): Promise<T>;
}

export function createEconomicClient(tokens: EconomicTokens): EconomicClient {
  return {
    get: (path, params) => economicRequest(tokens, path, { params }),
    getPage: (path, { pagesize = DEFAULT_PAGE_SIZE, skippages = 0, filter, sort } = {}) =>
      economicRequest(tokens, path, {
        params: { pagesize: Math.min(Math.max(pagesize, 1), MAX_PAGE_SIZE), skippages: Math.max(skippages, 0), filter, sort },
      }),
    post: (path, body) => economicRequest(tokens, path, { method: "POST", body }),
  };
}

// Bruges før tokens gemmes: /self svarer kun med gyldige tokens og giver firmanavnet til forbindelsesstatus.
export async function testEconomicTokens(tokens: EconomicTokens): Promise<{ success: boolean; message: string; companyName?: string }> {
  try {
    const self = await economicRequest<{ company?: { name?: string }; agreementNumber?: number }>(tokens, "/self");
    const companyName = self.company?.name ?? (self.agreementNumber ? `Aftale ${self.agreementNumber}` : undefined);
    return { success: true, message: `Forbundet til ${companyName ?? "e-conomic"}`, companyName };
  } catch (err) {
    return { success: false, message: err instanceof Error ? err.message : String(err) };
  }
}

// Kører fn med en klient for brugerens e-conomic-aftale; returnerer ECONOMIC_NOT_CONNECTED hvis brugeren ikke har forbundet e-conomic.
export async function withEconomicClient(userId: string, fn: (client: EconomicClient) => Promise<string>): Promise<string> {
  const tokens = await getEconomicTokens(userId);
  if (!tokens) return ECONOMIC_NOT_CONNECTED;

  try {
    return await fn(createEconomicClient(tokens));
  } catch (err) {
    if (!(err instanceof EconomicApiError)) throw err;
    if (err.status === 401) throw new Error("e-conomic afviste dine API-tokens. Tjek dem og forbind igen via Forbindelser i topmenuen.");
    // Demo-aftalen og læseadgang svarer 403 på skriveoperationer.
    if (err.status === 403) throw new Error(`e-conomic tillader ikke handlingen: ${err.message}`);
    if (err.status === 404) throw new Error(`e-conomic fandt det ikke: ${err.message}`);
    if (err.status === 400) throw new Error(`e-conomic afviste anmodningen: ${err.message}`);
    throw new Error(`e-conomic-fejl (${err.status}): ${err.message}`);
  }
}

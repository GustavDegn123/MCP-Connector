import { requireEnv } from "../../lib/env.js";

// Dinero bruger "personal integration": én virksomhedskonto, sat op via env. Der er ingen forbindelse pr. bruger;
// adgangen styres som de andre connectors via organisationens enabled_personal_connectors (kun platform admin kan ændre den).
const TOKEN_URL = "https://authz.dinero.dk/dineroapi/oauth/token";
const API = "https://api.dinero.dk";
const REQUEST_TIMEOUT_MS = 15_000;
// Tokenet lever en time; det fornyes lidt før, så et kald aldrig sendes med et token, der udløber undervejs.
const TOKEN_REFRESH_MARGIN_MS = 2 * 60 * 1000;
// Dinero tillader 60 kald i minuttet pr. integration.
const RATE_LIMIT = 60;
const RATE_WINDOW_MS = 60_000;
const MAX_RETRY_AFTER_MS = 10_000;
export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 1000;

// --- Access token (password grant med API-nøglen som både brugernavn og adgangskode); caches i memory ---

let cachedToken: { value: string; expiresAt: number } | null = null;
let pendingToken: Promise<string> | null = null;

async function fetchAccessToken(): Promise<string> {
  const apiKey = requireEnv("DINERO_API_KEY");
  const basic = Buffer.from(`${requireEnv("DINERO_CLIENT_ID")}:${requireEnv("DINERO_CLIENT_SECRET")}`).toString("base64");
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { Authorization: `Basic ${basic}`, "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({ grant_type: "password", scope: "read write", username: apiKey, password: apiKey }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const data = (await response.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error_description?: string; error?: string };
  if (!response.ok || !data.access_token) {
    throw new Error(`Dinero afviste login (${response.status}): ${data.error_description ?? data.error ?? response.statusText}. Tjek DINERO_CLIENT_ID, DINERO_CLIENT_SECRET og DINERO_API_KEY.`);
  }
  cachedToken = { value: data.access_token, expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000 - TOKEN_REFRESH_MARGIN_MS };
  return data.access_token;
}

async function getAccessToken(): Promise<string> {
  if (cachedToken && cachedToken.expiresAt > Date.now()) return cachedToken.value;
  // Samtidige kald deler ét token-opslag.
  pendingToken ??= fetchAccessToken().finally(() => {
    pendingToken = null;
  });
  return pendingToken;
}

// --- Rate limit: højst RATE_LIMIT kald pr. minut fra denne proces; kald ud over det venter på en ledig plads ---

const recentCalls: number[] = [];
let rateQueue: Promise<void> = Promise.resolve();

function acquireSlot(): Promise<void> {
  const slot = rateQueue.then(async () => {
    for (;;) {
      const now = Date.now();
      while (recentCalls.length && recentCalls[0] <= now - RATE_WINDOW_MS) recentCalls.shift();
      if (recentCalls.length < RATE_LIMIT) {
        recentCalls.push(now);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, recentCalls[0] + RATE_WINDOW_MS - now));
    }
  });
  rateQueue = slot.catch(() => undefined);
  return slot;
}

// --- API ---

export class DineroApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "DineroApiError";
  }
}

// Fejl kommer som { message, validationErrors: { Felt: "tekst" } } (eller med stort begyndelsesbogstav).
function errorMessage(body: Record<string, unknown>, fallback: string): string {
  const message = [body.message, body.Message, body.error_description, body.error].find((v): v is string => typeof v === "string") ?? fallback;
  const validation = body.validationErrors ?? body.ValidationErrors;
  if (!validation || typeof validation !== "object") return message;
  const details = Object.entries(validation as Record<string, unknown>).map(([field, text]) => `${field}: ${Array.isArray(text) ? text.join(", ") : String(text)}`);
  return details.length ? `${message} ${details.join("; ")}` : message;
}

interface RequestInit {
  method?: string;
  body?: unknown;
  params?: Record<string, string | number | boolean | undefined>;
}

async function send(url: URL, init: RequestInit, retried = false): Promise<Response> {
  await acquireSlot();
  const response = await fetch(url, {
    method: init.method ?? "GET",
    headers: {
      Authorization: `Bearer ${await getAccessToken()}`,
      Accept: "application/json",
      ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (retried) return response;
  // Tokenet kan være tilbagekaldt før tid: hent et nyt og prøv én gang til.
  if (response.status === 401) {
    cachedToken = null;
    return send(url, init, true);
  }
  // Andre processer (fx en anden maskine) deler grænsen; vent kort og prøv én gang til.
  if (response.status === 429) {
    const retryAfter = Number(response.headers.get("retry-after"));
    const waitMs = Math.min(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : MAX_RETRY_AFTER_MS, MAX_RETRY_AFTER_MS);
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    return send(url, init, true);
  }
  return response;
}

async function dineroRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const url = new URL(path, API);
  for (const [key, value] of Object.entries(init.params ?? {})) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  const response = await send(url, init);
  if (!response.ok) {
    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    throw new DineroApiError(response.status, errorMessage(data, response.statusText));
  }
  const text = await response.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

// --- Organisation: DINERO_ORGANIZATION_ID (Firma ID) hvis sat, ellers den eneste organisation API-nøglen giver adgang til ---

interface DineroOrganization {
  Id: number;
  Name: string;
  IsPro?: boolean;
}

let organizationId: Promise<string> | null = null;

async function lookupOrganizationId(): Promise<string> {
  const fromEnv = process.env.DINERO_ORGANIZATION_ID?.trim();
  if (fromEnv) return fromEnv;
  const orgs = await dineroRequest<DineroOrganization[]>("/v1/organizations", { params: { fields: "Id,Name,IsPro" } });
  if (orgs.length === 0) throw new Error("Dinero-nøglen giver ikke adgang til nogen organisation.");
  if (orgs.length > 1) {
    throw new Error(`Dinero-nøglen giver adgang til flere organisationer (${orgs.map((o) => `${o.Name}: ${o.Id}`).join(", ")}). Sæt DINERO_ORGANIZATION_ID.`);
  }
  // Uden Pro svarer alle andre kald 403.
  if (orgs[0].IsPro === false) throw new Error(`Dinero-organisationen ${orgs[0].Name} har ikke Dinero Pro, som API'et kræver.`);
  return String(orgs[0].Id);
}

function getOrganizationId(): Promise<string> {
  organizationId ??= lookupOrganizationId().catch((err) => {
    organizationId = null;
    throw err;
  });
  return organizationId;
}

// --- Klient: stier er relative til organisationen, fx "/invoices" → /v1/{organizationId}/invoices ---

export interface DineroPage<T> {
  Collection: T[] | null;
  Pagination: { MaxPageSizeAllowed: number; PageSize: number; Result: number; ResultWithoutFilter: number; Page: number };
}

export interface DineroClient {
  get<T>(path: string, params?: RequestInit["params"]): Promise<T>;
  post<T>(path: string, body: unknown): Promise<T>;
}

export const dineroClient: DineroClient = {
  get: async (path, params) => dineroRequest(`/v1/${await getOrganizationId()}${path}`, { params }),
  post: async (path, body) => dineroRequest(`/v1/${await getOrganizationId()}${path}`, { method: "POST", body }),
};

// Oversætter API-fejl til beskeder, brugeren kan handle på; andre fejl returneres uændret.
export function dineroError(err: unknown): unknown {
  if (!(err instanceof DineroApiError)) return err;
  if (err.status === 401) return new Error("Dinero afviste adgangstokenet. Tjek integrationens nøgler.");
  if (err.status === 403) return new Error(`Dinero tillader ikke handlingen (kræver Dinero Pro og skriveadgang): ${err.message}`);
  if (err.status === 404) return new Error(`Dinero fandt det ikke: ${err.message}`);
  if (err.status === 400) return new Error(`Dinero afviste anmodningen: ${err.message}`);
  if (err.status === 429) return new Error("Dinero begrænser antallet af kald (60 pr. minut). Prøv igen om lidt.");
  return new Error(`Dinero-fejl (${err.status}): ${err.message}`);
}

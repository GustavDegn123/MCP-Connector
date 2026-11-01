import { createHash } from "node:crypto";
import { getDineroConnection, getOrgDineroConnection, upsertDineroConnection } from "../../db/supabase.js";
import { decryptSecret, encryptSecret } from "../../lib/encryption.js";
import { requireEnv } from "../../lib/env.js";

// Dinero er en personlig connector: hver bruger indsætter en API-nøgle fra sin egen Dinero-organisation
// (Integrationer → Se og opret API-nøgler). Nøglen gemmes krypteret i dinero_connections; vores client id
// og secret (DINERO_CLIENT_ID/SECRET) bruges sammen med nøglen til at hente et access token.
export const DINERO_NOT_CONNECTED = "Ingen Dinero-forbindelse. Forbind Dinero via Forbindelser i topmenuen, eller brug connect_service for at få et forbindelseslink.";
const TOKEN_URL = "https://authz.dinero.dk/dineroapi/oauth/token";
const API = "https://api.dinero.dk";
const REQUEST_TIMEOUT_MS = 15_000;
// Tokenet lever en time; det fornyes lidt før, så et kald aldrig sendes med et token, der udløber undervejs.
const TOKEN_REFRESH_MARGIN_MS = 2 * 60 * 1000;
// Dinero tillader 60 kald i minuttet; grænsen holdes pr. API-nøgle.
const RATE_LIMIT = 60;
const RATE_WINDOW_MS = 60_000;
const MAX_RETRY_AFTER_MS = 10_000;
export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 1000;

export class DineroApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "DineroApiError";
  }
}

// --- Pr. API-nøgle: access token (password grant med nøglen som brugernavn og adgangskode) og rate limit, i memory ---

interface KeyState {
  token: { value: string; expiresAt: number } | null;
  pendingToken: Promise<string> | null;
  recentCalls: number[];
  queue: Promise<void>;
}

// Nøglet på en hash af API-nøglen, så en ny nøgle (forbind igen) aldrig genbruger et gammelt token.
const keyStates = new Map<string, KeyState>();

function keyState(apiKey: string): KeyState {
  const id = createHash("sha256").update(apiKey).digest("hex");
  let state = keyStates.get(id);
  if (!state) {
    state = { token: null, pendingToken: null, recentCalls: [], queue: Promise.resolve() };
    keyStates.set(id, state);
  }
  return state;
}

async function fetchAccessToken(apiKey: string, state: KeyState): Promise<string> {
  const basic = Buffer.from(`${requireEnv("DINERO_CLIENT_ID")}:${requireEnv("DINERO_CLIENT_SECRET")}`).toString("base64");
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { Authorization: `Basic ${basic}`, "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({ grant_type: "password", scope: "read write", username: apiKey, password: apiKey }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const data = (await response.json().catch(() => ({}))) as { access_token?: string; expires_in?: number };
  if (!response.ok || !data.access_token) {
    // 400/401 betyder i praksis en ugyldig eller slettet API-nøgle.
    throw new DineroApiError(response.status === 400 ? 401 : response.status, "Dinero afviste API-nøglen.");
  }
  state.token = { value: data.access_token, expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000 - TOKEN_REFRESH_MARGIN_MS };
  return data.access_token;
}

function getAccessToken(apiKey: string, state: KeyState): Promise<string> {
  if (state.token && state.token.expiresAt > Date.now()) return Promise.resolve(state.token.value);
  // Samtidige kald deler ét token-opslag.
  state.pendingToken ??= fetchAccessToken(apiKey, state).finally(() => {
    state.pendingToken = null;
  });
  return state.pendingToken;
}

// Højst RATE_LIMIT kald pr. minut pr. nøgle fra denne proces; kald ud over det venter på en ledig plads.
function acquireSlot(state: KeyState): Promise<void> {
  const slot = state.queue.then(async () => {
    for (;;) {
      const now = Date.now();
      while (state.recentCalls.length && state.recentCalls[0] <= now - RATE_WINDOW_MS) state.recentCalls.shift();
      if (state.recentCalls.length < RATE_LIMIT) {
        state.recentCalls.push(now);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, state.recentCalls[0] + RATE_WINDOW_MS - now));
    }
  });
  // Fejlen når kalderen via slot; køen selv skal bare fortsætte til næste kald.
  state.queue = slot.catch(() => undefined);
  return slot;
}

// --- API ---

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

async function send(apiKey: string, url: URL, init: RequestInit, retried = false): Promise<Response> {
  const state = keyState(apiKey);
  await acquireSlot(state);
  const response = await fetch(url, {
    method: init.method ?? "GET",
    headers: {
      Authorization: `Bearer ${await getAccessToken(apiKey, state)}`,
      Accept: "application/json",
      ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (retried) return response;
  // Tokenet kan være tilbagekaldt før tid: hent et nyt og prøv én gang til.
  if (response.status === 401) {
    state.token = null;
    return send(apiKey, url, init, true);
  }
  // Andre processer (fx en anden maskine) deler grænsen; vent kort og prøv én gang til.
  if (response.status === 429) {
    const retryAfter = Number(response.headers.get("retry-after"));
    const waitMs = Math.min(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : MAX_RETRY_AFTER_MS, MAX_RETRY_AFTER_MS);
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    return send(apiKey, url, init, true);
  }
  return response;
}

async function dineroRequest<T>(apiKey: string, path: string, init: RequestInit = {}): Promise<T> {
  const url = new URL(path, API);
  for (const [key, value] of Object.entries(init.params ?? {})) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  const response = await send(apiKey, url, init);
  if (!response.ok) {
    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    throw new DineroApiError(response.status, errorMessage(data, response.statusText));
  }
  const text = await response.text();
  return (text ? JSON.parse(text) : undefined) as T;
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

function createDineroClient(apiKey: string, organizationId: string): DineroClient {
  const base = `/v1/${encodeURIComponent(organizationId)}`;
  return {
    get: (path, params) => dineroRequest(apiKey, `${base}${path}`, { params }),
    post: (path, body) => dineroRequest(apiKey, `${base}${path}`, { method: "POST", body }),
  };
}

// --- Forbindelse: nøglen testes og organisationen slås op, før den gemmes ---

interface DineroOrganization {
  Id: number;
  Name: string;
  IsPro?: boolean;
}

export async function saveDineroConnection(userId: string, apiKey: string): Promise<{ success: boolean; message: string }> {
  let orgs: DineroOrganization[];
  try {
    orgs = await dineroRequest<DineroOrganization[]>(apiKey, "/v1/organizations", { params: { fields: "Id,Name,IsPro" } });
  } catch (err) {
    if (err instanceof DineroApiError && (err.status === 401 || err.status === 403)) {
      return { success: false, message: "Dinero afviste API-nøglen. Tjek at den er kopieret korrekt og ikke er slettet i Dinero." };
    }
    throw err;
  }
  // API-nøgler oprettes pr. organisation, så der er normalt præcis én.
  const pro = orgs.filter((o) => o.IsPro !== false);
  if (orgs.length === 0) return { success: false, message: "API-nøglen giver ikke adgang til nogen Dinero-organisation." };
  if (pro.length === 0) return { success: false, message: `${orgs[0].Name} har ikke Dinero Pro, som kræves for at bruge integrationer.` };
  if (pro.length > 1) {
    return { success: false, message: `API-nøglen giver adgang til flere organisationer (${pro.map((o) => o.Name).join(", ")}). Opret en nøgle i den organisation, du vil forbinde.` };
  }
  const org = pro[0];
  await upsertDineroConnection({ userId, apiKey: encryptSecret(apiKey), organizationId: String(org.Id), organizationName: org.Name });
  return { success: true, message: `Forbundet til ${org.Name}` };
}

// Klient for brugerens Dinero-organisation, eller null uden forbindelse.
export async function getDineroClient(userId: string): Promise<DineroClient | null> {
  const row = await getDineroConnection(userId);
  return row ? createDineroClient(decryptSecret(row.apiKey), row.organizationId) : null;
}

// Klient for organisationens Dinero (til sync-jobbet), eller null. Forbindelsen findes kun via organisationens egne,
// aktive brugere og kun når orgen har Dinero slået til (getOrgDineroConnection), så nøglen aldrig hentes uden org-tjek.
export async function getOrgDineroClient(
  orgId: string,
): Promise<{ client: DineroClient; organizationName: string | null; otherDineroOrganizations: number } | null> {
  const row = await getOrgDineroConnection(orgId);
  if (!row) return null;
  return { client: createDineroClient(decryptSecret(row.apiKey), row.organizationId), organizationName: row.organizationName, otherDineroOrganizations: row.otherDineroOrganizations };
}

// Kører fn med brugerens klient; kaster DINERO_NOT_CONNECTED uden forbindelse og oversætter API-fejl.
export async function withDineroClient(userId: string, fn: (client: DineroClient) => Promise<string>): Promise<string> {
  const client = await getDineroClient(userId);
  if (!client) throw new Error(DINERO_NOT_CONNECTED);
  try {
    return await fn(client);
  } catch (err) {
    throw dineroError(err);
  }
}

// Oversætter API-fejl til beskeder, brugeren kan handle på; andre fejl returneres uændret.
export function dineroError(err: unknown): unknown {
  if (!(err instanceof DineroApiError)) return err;
  if (err.status === 401) return new Error("Dinero afviste din API-nøgle. Opret en ny nøgle i Dinero og forbind igen via Forbindelser.");
  if (err.status === 403) return new Error(`Dinero tillader ikke handlingen (kræver Dinero Pro og skriveadgang): ${err.message}`);
  if (err.status === 404) return new Error(`Dinero fandt det ikke: ${err.message}`);
  if (err.status === 400) return new Error(`Dinero afviste anmodningen: ${err.message}`);
  if (err.status === 429) return new Error("Dinero begrænser antallet af kald (60 pr. minut). Prøv igen om lidt.");
  return new Error(`Dinero-fejl (${err.status}): ${err.message}`);
}

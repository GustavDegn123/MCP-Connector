import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { getEconomicConnection, upsertEconomicConnection } from "../../db/supabase.js";
import { decryptSecret, encryptSecret } from "../../lib/encryption.js";
import { requireEnv, SERVER_URL } from "../../lib/env.js";
import { logWarning } from "../../lib/log.js";
export { encryptSecret } from "../../lib/encryption.js";

export const ECONOMIC_NOT_CONNECTED = "Ingen e-conomic-forbindelse. Forbind e-conomic via Forbindelser i topmenuen, eller brug connect_service for at få et forbindelseslink.";
const API = "https://restapi.e-conomic.com";
const REQUEST_TIMEOUT_MS = 15_000;
// e-conomic tillader 100 kald pr. 10 sekunder; grænsen holdes pr. aftale (grant token) fra denne proces.
const RATE_LIMIT = 100;
const RATE_WINDOW_MS = 10_000;
const MAX_RETRY_AFTER_MS = 10_000;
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

// --- Installation (e-conomics "OAuth"): kunden godkender appen og sendes tilbage med ?token=<grant token> ---

export const ECONOMIC_CALLBACK_PATH = "/auth/economic/callback";
export const ECONOMIC_STATE_COOKIE = "economic_connect";
export const ECONOMIC_STATE_TTL_MS = 10 * 60 * 1000;
const INSTALL_URL = "https://secure.e-conomic.com/secure/api1/requestaccess.aspx";

// e-conomic sender ingen state tilbage, så flowet bindes til brugeren med en signeret cookie, sat når det startes.
// Uden den kunne et link med en fremmed aftales token koble brugerens konto på den aftale.
export interface EconomicState {
  userId: string;
  // Sat når forbindelsen startes fra MCP-loginets connection-side (/oauth/connect).
  pending?: string;
  exp: number;
}

function stateKey(): Buffer {
  return createHmac("sha256", requireEnv("ECONOMIC_APP_SECRET_TOKEN")).update("economic-connect-state").digest();
}

export function signEconomicState(data: EconomicState): string {
  const payload = Buffer.from(JSON.stringify(data)).toString("base64url");
  return `${payload}.${createHmac("sha256", stateKey()).update(payload).digest("base64url")}`;
}

export function verifyEconomicState(value: unknown): EconomicState | null {
  if (typeof value !== "string") return null;
  const [payload, signature] = value.split(".");
  if (!payload || !signature) return null;

  const expected = Buffer.from(createHmac("sha256", stateKey()).update(payload).digest("base64url"));
  const actual = Buffer.from(signature);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;

  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString()) as EconomicState;
    return typeof data.userId === "string" && data.exp > Date.now() ? data : null;
  } catch (err) {
    // Signaturen passede, men indholdet kunne ikke læses; tokenet afvises. Indholdet logges ikke.
    logWarning("e-conomic-state med gyldig signatur kunne ikke læses", err);
    return null;
  }
}

export function getEconomicInstallUrl(): string {
  const url = new URL(INSTALL_URL);
  url.searchParams.set("appPublicToken", requireEnv("ECONOMIC_APP_PUBLIC_TOKEN"));
  url.searchParams.set("redirectUrl", process.env.ECONOMIC_REDIRECT_URL || `${SERVER_URL}${ECONOMIC_CALLBACK_PATH}`);
  return url.href;
}

// Grant tokens fra installationen hører til vores app, så app secret tages fra miljøet. Tokens testes før de gemmes.
export async function saveEconomicGrant(userId: string, agreementGrantToken: string): Promise<{ success: boolean; message: string }> {
  const tokens = { appSecretToken: requireEnv("ECONOMIC_APP_SECRET_TOKEN"), agreementGrantToken };
  const test = await testEconomicTokens(tokens);
  if (!test.success) return test;
  await upsertEconomicConnection({
    userId,
    appSecretToken: encryptSecret(tokens.appSecretToken),
    agreementGrantToken: encryptSecret(tokens.agreementGrantToken),
    companyName: test.companyName ?? null,
  });
  return test;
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

// --- Rate limit pr. aftale, i memory (som Dinero i dinero/auth.ts) ---

interface AgreementState {
  recentCalls: number[];
  queue: Promise<void>;
}

// Nøglet på en hash af grant tokenet, så tokens aldrig ligger i klartekst som map-nøgler.
const agreementStates = new Map<string, AgreementState>();

function agreementState(tokens: EconomicTokens): AgreementState {
  const id = createHash("sha256").update(tokens.agreementGrantToken).digest("hex");
  let state = agreementStates.get(id);
  if (!state) {
    state = { recentCalls: [], queue: Promise.resolve() };
    agreementStates.set(id, state);
  }
  return state;
}

// Højst RATE_LIMIT kald pr. vindue pr. aftale; kald ud over det venter på en ledig plads.
function acquireSlot(state: AgreementState): Promise<void> {
  const slot = state.queue.then(async () => {
    for (;;) {
      const now = Date.now();
      while (state.recentCalls.length && state.recentCalls[0]! <= now - RATE_WINDOW_MS) state.recentCalls.shift();
      if (state.recentCalls.length < RATE_LIMIT) {
        state.recentCalls.push(now);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, state.recentCalls[0]! + RATE_WINDOW_MS - now));
    }
  });
  // Fejlen når kalderen via slot; køen selv skal bare fortsætte til næste kald.
  state.queue = slot.catch(() => undefined);
  return slot;
}

type EconomicRequestInit = { method?: string; body?: unknown; params?: Record<string, string | number | undefined> };

async function send(tokens: EconomicTokens, url: URL, init: EconomicRequestInit, retried = false): Promise<Response> {
  await acquireSlot(agreementState(tokens));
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
  // Andre processer deler grænsen; vent kort og prøv én gang til.
  if (response.status === 429 && !retried) {
    const retryAfter = Number(response.headers.get("retry-after"));
    const waitMs = Math.min(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : MAX_RETRY_AFTER_MS, MAX_RETRY_AFTER_MS);
    await new Promise((resolve) => setTimeout(resolve, waitMs));
    return send(tokens, url, init, true);
  }
  return response;
}

// path kan også være en fuld URL (fx pagination.nextPage).
export async function economicRequest<T>(tokens: EconomicTokens, path: string, init: EconomicRequestInit = {}): Promise<T> {
  const url = new URL(path, API);
  for (const [key, value] of Object.entries(init.params ?? {})) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  const response = await send(tokens, url, init);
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
    logWarning("e-conomic-tokens kunne ikke testes", err);
    return { success: false, message: err instanceof Error ? err.message : String(err) };
  }
}

// Kører fn med en klient for brugerens e-conomic-aftale; kaster ECONOMIC_NOT_CONNECTED hvis brugeren ikke har forbundet e-conomic.
export async function withEconomicClient(userId: string, fn: (client: EconomicClient) => Promise<string>): Promise<string> {
  const tokens = await getEconomicTokens(userId);
  if (!tokens) throw new Error(ECONOMIC_NOT_CONNECTED);

  try {
    return await fn(createEconomicClient(tokens));
  } catch (err) {
    throw economicError(err);
  }
}

// Oversætter API-fejl til beskeder, brugeren kan handle på; andre fejl returneres uændret.
export function economicError(err: unknown): unknown {
  if (!(err instanceof EconomicApiError)) return err;
  if (err.status === 401) return new Error("e-conomic afviste dine API-tokens. Tjek dem og forbind igen via Forbindelser i topmenuen.");
  // Demo-aftalen og læseadgang svarer 403 på skriveoperationer.
  if (err.status === 403) return new Error(`e-conomic tillader ikke handlingen: ${err.message}`);
  if (err.status === 404) return new Error(`e-conomic fandt det ikke: ${err.message}`);
  if (err.status === 400) return new Error(`e-conomic afviste anmodningen: ${err.message}`);
  if (err.status === 429) return new Error("e-conomic begrænser antallet af kald (100 pr. 10 sekunder). Prøv igen om lidt.");
  return new Error(`e-conomic-fejl (${err.status}): ${err.message}`);
}

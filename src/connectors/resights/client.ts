// Resights' data-API. app.resights.dk/api/* er kun SPA'ens catch-all (svarer HTML med 200 på alt),
// så alle kald går direkte til api.resights.dk med brugerens eget session-token som cookie.
export const BASE_URL = "https://api.resights.dk/api/v2";
const TIMEOUT_MS = 30_000;

export class ResightsError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "ResightsError";
  }
}

type QueryValue = string | number | boolean | undefined;

interface RequestOptions {
  method?: "GET" | "POST";
  query?: Record<string, QueryValue>;
  body?: unknown;
}

// Alle kald går gennem schedule(); rate limiting (kø, token bucket, retry på 429) indsættes her.
function schedule<T>(task: () => Promise<T>): Promise<T> {
  return task();
}

function errorMessage(data: unknown): string | undefined {
  if (!data || typeof data !== "object") return undefined;
  if ("message" in data && typeof data.message === "string") return data.message;
  // users-api svarer { error: { detail } }.
  if ("error" in data && data.error && typeof data.error === "object" && "detail" in data.error && typeof data.error.detail === "string") {
    return data.error.detail;
  }
  return undefined;
}

// Uden token (login og refresh) sendes ingen cookie.
export async function resightsFetch<T>(path: string, token: string | undefined, { method = "GET", query, body }: RequestOptions = {}): Promise<T> {
  const url = new URL(`${BASE_URL}${path}`);
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }

  const res = await schedule(() =>
    fetch(url, {
      method,
      headers: {
        Accept: "application/json",
        ...(token && { Cookie: `token=${token}` }),
        ...(body !== undefined && { "Content-Type": "application/json" }),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    }),
  );

  const text = await res.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    data = undefined;
  }

  // 401 håndteres af withResightsClient (fornyer tokenet eller beder brugeren forbinde igen).
  if (res.status === 401) throw new ResightsError(errorMessage(data) ?? "Ikke logget ind i Resights.", 401);
  // Et gyldigt token giver 403 "Insufficient permissions" på data, abonnementet ikke dækker.
  if (res.status === 403) {
    throw new ResightsError("Dit Resights-abonnement giver ikke adgang til dette data (403 Insufficient permissions).", 403);
  }
  if (res.status === 404) {
    console.warn(`[resights] 404 ${method} ${url.pathname}: ${errorMessage(data) ?? ""}`);
    throw new ResightsError(errorMessage(data) ?? "Ikke fundet i Resights.", 404);
  }
  if (!res.ok) throw new ResightsError(`Resights-fejl (${res.status}): ${errorMessage(data) ?? text.slice(0, 200)}`, res.status);
  if (data === undefined) throw new ResightsError(`Resights svarede ikke med JSON (${method} ${url.pathname}).`, res.status);
  return data as T;
}

// Bundet til én brugers access token; tools får en klient og kender ikke tokenet.
export interface ResightsClient {
  get<T>(path: string, query?: Record<string, QueryValue>): Promise<T>;
  post<T>(path: string, body: unknown, query?: Record<string, QueryValue>): Promise<T>;
}

export function createResightsClient(token: string): ResightsClient {
  return {
    get: (path, query) => resightsFetch(path, token, { query }),
    post: (path, body, query) => resightsFetch(path, token, { method: "POST", body, query }),
  };
}

// 404 er et gyldigt svar ved opslag på ét id; returnér undefined, så toolet kan give en venlig besked.
export async function orNotFound<T>(request: Promise<T>): Promise<T | undefined> {
  try {
    return await request;
  } catch (err) {
    if (err instanceof ResightsError && err.status === 404) return undefined;
    throw err;
  }
}

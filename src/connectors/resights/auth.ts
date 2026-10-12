import { getResightsConnection, upsertResightsConnection } from "../../db/supabase.js";
import { decryptSecret, encryptSecret } from "../../lib/encryption.js";
import { createResightsClient, resightsFetch, ResightsError, type ResightsClient } from "./client.js";

export const RESIGHTS_NOT_CONNECTED =
  "Ingen Resights-forbindelse. Forbind din Resights-konto via Forbindelser i topmenuen, eller brug connect_service for at få et forbindelseslink.";
export const RESIGHTS_EXPIRED =
  "Resights-sessionen er udløbet. Forbind din Resights-konto igen via Forbindelser, eller brug connect_service for at få et nyt link.";

// Access tokenet fornyes lidt før udløb, så et kald ikke når at få 401 undervejs.
const REFRESH_MARGIN_MS = 60_000;

export interface ResightsTokens {
  access: string;
  refresh: string | null;
}

interface JwtClaims {
  exp?: number;
  email?: string;
  username?: string;
}

function claims(token: string): JwtClaims | undefined {
  try {
    return JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
}

function expiresAt(token: string): string | null {
  const exp = claims(token)?.exp;
  return typeof exp === "number" ? new Date(exp * 1000).toISOString() : null;
}

// users-api pakker svaret ind som { data: {...}, error: null }.
function unwrap<T>(body: { data?: T | null } | undefined): T | undefined {
  return body?.data ?? undefined;
}

// Samme login som web-appen; remember_me giver et langtidsholdbart refresh token.
export async function loginResights(email: string, password: string): Promise<ResightsTokens> {
  try {
    const body = await resightsFetch<{ data?: { token?: string; access?: string; refresh?: string } | null }>("/users-api/login/", undefined, {
      method: "POST",
      body: { email, password, remember_me: true },
    });
    const data = unwrap(body);
    const access = data?.token ?? data?.access;
    if (!access) throw new ResightsError("Resights returnerede ikke et token ved login.");
    return { access, refresh: data?.refresh ?? null };
  } catch (err) {
    // Ukendt email giver 404, forkert adgangskode 400/401.
    if (err instanceof ResightsError && [400, 401, 404].includes(err.status ?? 0)) {
      throw new ResightsError("Forkert email eller adgangskode til Resights.", err.status);
    }
    throw err;
  }
}

async function refreshAccess(refresh: string): Promise<ResightsTokens> {
  const body = await resightsFetch<{ data?: { access?: string; refresh?: string } | null }>("/users-api/selfservice/refresh/", undefined, {
    method: "POST",
    body: { refresh },
  });
  const data = unwrap(body);
  if (!data?.access) throw new ResightsError("Resights returnerede ikke et nyt token.", 401);
  // Roterer Resights refresh tokenet, bruges det nye; ellers genbruges det gamle.
  return { access: data.access, refresh: data.refresh ?? refresh };
}

// Til brugere der logger ind i Resights med Google/Microsoft og derfor ingen adgangskode har:
// de indsætter refresh_token-cookien fra resights.dk, og vi henter selv et access token.
export async function tokensFromRefreshToken(refresh: string): Promise<ResightsTokens> {
  try {
    return await refreshAccess(refresh);
  } catch (err) {
    if (err instanceof ResightsError && err.status === 401) throw new ResightsError("Refresh-tokenet er ugyldigt eller udløbet.", 401);
    throw err;
  }
}

async function storeTokens(userId: string, tokens: ResightsTokens, fallbackEmail: string | null): Promise<void> {
  const c = claims(tokens.access);
  await upsertResightsConnection({
    userId,
    accessToken: encryptSecret(tokens.access),
    refreshToken: tokens.refresh ? encryptSecret(tokens.refresh) : null,
    accessExpiresAt: expiresAt(tokens.access),
    refreshExpiresAt: tokens.refresh ? expiresAt(tokens.refresh) : null,
    resightsEmail: c?.email ?? c?.username ?? fallbackEmail,
  });
}

// Tokenet testes mod data-API'et, før det gemmes, så en forbindelse uden dataadgang aldrig overskriver en virkende.
export async function saveResightsConnection(userId: string, tokens: ResightsTokens): Promise<{ email: string | null }> {
  await createResightsClient(tokens.access).get("/cvr/companies", { size: 1, includes: "cvr_number" });
  await storeTokens(userId, tokens, null);
  const c = claims(tokens.access);
  return { email: c?.email ?? c?.username ?? null };
}

// Samtidige tool-kald for samme bruger deler én fornyelse, så et roteret refresh token ikke bruges to gange.
const refreshing = new Map<string, Promise<string>>();

// Returnerer et gyldigt access token (null uden forbindelse); fornyer via refresh tokenet ved udløb eller force.
async function accessToken(userId: string, force = false): Promise<string | null> {
  const row = await getResightsConnection(userId);
  if (!row) return null;

  const expires = row.accessExpiresAt ? Date.parse(row.accessExpiresAt) : undefined;
  if (!force && (expires === undefined || expires - REFRESH_MARGIN_MS > Date.now())) return decryptSecret(row.accessToken);
  if (!row.refreshToken) throw new ResightsError(RESIGHTS_EXPIRED, 401);

  let pending = refreshing.get(userId);
  if (!pending) {
    const refreshToken = decryptSecret(row.refreshToken);
    pending = (async () => {
      try {
        const tokens = await refreshAccess(refreshToken);
        await storeTokens(userId, tokens, row.resightsEmail);
        return tokens.access;
      } catch (err) {
        if (err instanceof ResightsError && err.status === 401) throw new ResightsError(RESIGHTS_EXPIRED, 401);
        throw err;
      }
    })().finally(() => refreshing.delete(userId));
    refreshing.set(userId, pending);
  }
  return pending;
}

export async function withResightsClient(userId: string, fn: (client: ResightsClient) => Promise<string>): Promise<string> {
  const token = await accessToken(userId);
  if (!token) return RESIGHTS_NOT_CONNECTED;
  try {
    return await fn(createResightsClient(token));
  } catch (err) {
    if (!(err instanceof ResightsError) || err.status !== 401) throw err;
  }

  // Tokenet kan være tilbagekaldt før udløb (fx logget ud i Resights): forny én gang og prøv igen.
  const fresh = await accessToken(userId, true);
  if (!fresh) return RESIGHTS_NOT_CONNECTED;
  try {
    return await fn(createResightsClient(fresh));
  } catch (err) {
    if (err instanceof ResightsError && err.status === 401) throw new ResightsError(RESIGHTS_EXPIRED, 401);
    throw err;
  }
}

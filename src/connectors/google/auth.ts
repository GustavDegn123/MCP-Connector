import { createHmac, timingSafeEqual } from "node:crypto";
import { google } from "googleapis";
import { requireEnv, SERVER_URL } from "../../lib/env.js";
import { readTokenColumns, supabase } from "../../db/supabase.js";
import { encryptSecret } from "../../lib/encryption.js";
import { logWarning } from "../../lib/log.js";

export const GOOGLE_SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/calendar",
  "https://www.googleapis.com/auth/drive.readonly",
  "https://www.googleapis.com/auth/contacts.readonly",
  "https://www.googleapis.com/auth/tasks",
];
export const GOOGLE_CALLBACK_PATH = "/auth/google/callback";
export const GOOGLE_NOT_CONNECTED = "Ingen Google-forbindelse. Forbind din Google-konto via Forbindelser i topmenuen, eller brug connect_service for at få et forbindelseslink.";
const GOOGLE_RECONNECT = `Forbind igen via ${SERVER_URL}/auth/google/login.`;

const STATE_TTL_MS = 10 * 60 * 1000;
// Forny lidt før udløb, så et token ikke dør midt i et API-kald.
const EXPIRY_BUFFER_MS = 5 * 60 * 1000;

export type GoogleAuth = InstanceType<typeof google.auth.OAuth2>;

function oauthClient(redirectUri = `${SERVER_URL}${GOOGLE_CALLBACK_PATH}`): GoogleAuth {
  return new google.auth.OAuth2(
    requireEnv("GOOGLE_CLIENT_ID"),
    requireEnv("GOOGLE_CLIENT_SECRET"),
    redirectUri,
  );
}

// --- Signeret state (som Slack og Microsoft): overlever på tværs af Fly-maskiner uden lager ---

interface GoogleState {
  userId: string;
  // Sat når forbindelsen startes fra MCP-loginets connection-side (/oauth/connect).
  pending?: string;
  exp: number;
}

function stateKey(): Buffer {
  return createHmac("sha256", requireEnv("GOOGLE_CLIENT_SECRET")).update("google-oauth-state").digest();
}

function signState(data: GoogleState): string {
  const payload = Buffer.from(JSON.stringify(data)).toString("base64url");
  return `${payload}.${createHmac("sha256", stateKey()).update(payload).digest("base64url")}`;
}

export function verifyGoogleState(value: string): GoogleState | null {
  const [payload, signature] = value.split(".");
  if (!payload || !signature) return null;

  const expected = Buffer.from(createHmac("sha256", stateKey()).update(payload).digest("base64url"));
  const actual = Buffer.from(signature);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;

  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString()) as GoogleState;
    return typeof data.userId === "string" && data.exp > Date.now() ? data : null;
  } catch (err) {
    // Signaturen passede, men indholdet kunne ikke læses; tokenet afvises. Indholdet logges ikke.
    logWarning("Google-state med gyldig signatur kunne ikke læses", err);
    return null;
  }
}

// --- OAuth ---

export function getGoogleAuthUrl(userId: string, pending?: string): string {
  return oauthClient().generateAuthUrl({
    scope: GOOGLE_SCOPES,
    // offline + consent: Google udleverer kun refresh token ved første samtykke, medmindre der spørges igen.
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: true,
    state: signState({ userId, pending, exp: Date.now() + STATE_TTL_MS }),
  });
}

export interface GoogleTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: Date;
}

export async function exchangeGoogleCode(code: string, redirectUri?: string): Promise<GoogleTokens & { missingScopes: string[] }> {
  const { tokens } = await oauthClient(redirectUri).getToken(code);
  if (!tokens.access_token) throw new Error("Google returnerede intet access token");
  if (!tokens.refresh_token) throw new Error("Google returnerede intet refresh token – mangler access_type=offline/prompt=consent?");
  // Brugeren kan fravælge enkelte tilladelser på Googles samtykkeside.
  const granted = new Set((tokens.scope ?? "").split(" "));
  return {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresAt: new Date(tokens.expiry_date ?? Date.now() + 3600 * 1000),
    missingScopes: GOOGLE_SCOPES.filter((s) => !granted.has(s)),
  };
}

// --- Tokens (google_tokens). Krypteres ved skrivning; klartekst fra før krypteringen læses og krypteres i baggrunden ---

export async function saveGoogleTokens(userId: string, accessToken: string, refreshToken: string, expiresAt: Date): Promise<void> {
  const { error } = await supabase()
    .from("google_tokens")
    .upsert(
      { user_id: userId, access_token: encryptSecret(accessToken), refresh_token: encryptSecret(refreshToken), expires_at: expiresAt.toISOString() },
      { onConflict: "user_id" },
    );
  if (error) throw new Error(`Kunne ikke gemme Google-tokens: ${error.message}`);
}

export async function getGoogleTokens(userId: string): Promise<GoogleTokens | null> {
  const { data, error } = await supabase()
    .from("google_tokens")
    .select("access_token, refresh_token, expires_at")
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error(`Kunne ikke hente Google-tokens: ${error.message}`);
  if (!data) return null;
  const tokens = readTokenColumns(
    "google_tokens",
    { user_id: userId },
    { access_token: data.access_token as string, refresh_token: data.refresh_token as string },
  );
  return { accessToken: tokens.access_token, refreshToken: tokens.refresh_token, expiresAt: new Date(data.expires_at) };
}

export class GoogleNotConnectedError extends Error {
  constructor(message = GOOGLE_NOT_CONNECTED) {
    super(message);
    this.name = "GoogleNotConnectedError";
  }
}

export async function refreshGoogleTokenIfNeeded(userId: string): Promise<string> {
  const tokens = await getGoogleTokens(userId);
  if (!tokens) throw new GoogleNotConnectedError();
  if (tokens.expiresAt.getTime() - Date.now() > EXPIRY_BUFFER_MS) return tokens.accessToken;

  const client = oauthClient();
  client.setCredentials({ refresh_token: tokens.refreshToken });
  let credentials;
  try {
    ({ credentials } = await client.refreshAccessToken());
  } catch (err) {
    // invalid_grant: brugeren har trukket adgangen tilbage, eller refresh tokenet er udløbet.
    if (errorStatus(err) === 400 || errorStatus(err) === 401) {
      throw new GoogleNotConnectedError(`Google-forbindelsen er udløbet eller tilbagekaldt. ${GOOGLE_RECONNECT}`);
    }
    throw err;
  }
  if (!credentials.access_token) throw new Error("Google returnerede intet access token ved fornyelse");

  const expiresAt = new Date(credentials.expiry_date ?? Date.now() + 3600 * 1000);
  // Google sender sjældent et nyt refresh token; ellers beholdes det gamle.
  await saveGoogleTokens(userId, credentials.access_token, credentials.refresh_token ?? tokens.refreshToken, expiresAt);
  return credentials.access_token;
}

export function createGoogleClient(accessToken: string): GoogleAuth {
  const client = oauthClient();
  client.setCredentials({ access_token: accessToken });
  return client;
}

// --- Fejl ---

function errorStatus(err: unknown): number | undefined {
  const e = err as { status?: unknown; code?: unknown; response?: { status?: unknown } };
  const status = e?.response?.status ?? e?.status ?? e?.code;
  return typeof status === "number" ? status : undefined;
}

function errorReason(err: unknown): string | undefined {
  const data = (err as { response?: { data?: any } })?.response?.data;
  return data?.error?.errors?.[0]?.reason ?? data?.error?.status ?? (typeof data?.error === "string" ? data.error : undefined);
}

function errorMessage(err: unknown): string {
  const data = (err as { response?: { data?: any } })?.response?.data;
  return data?.error?.message ?? data?.error_description ?? (err instanceof Error ? err.message : String(err));
}

// Kører fn med brugerens Google-klient; returnerer GOOGLE_NOT_CONNECTED hvis brugeren ikke har forbundet Google.
export async function withGoogleClient(userId: string, fn: (auth: GoogleAuth) => Promise<string>): Promise<string> {
  // GoogleNotConnectedError kastes videre: uden forbindelse er intet udført.
  const accessToken = await refreshGoogleTokenIfNeeded(userId);

  try {
    return await fn(createGoogleClient(accessToken));
  } catch (err) {
    const status = errorStatus(err);
    if (status === undefined) throw err;
    if (status === 401) throw new Error(`Google-forbindelsen virker ikke længere. ${GOOGLE_RECONNECT}`);
    const reason = errorReason(err);
    if (status === 403 && (reason === "insufficientPermissions" || reason === "PERMISSION_DENIED" || reason === "ACCESS_TOKEN_SCOPE_INSUFFICIENT")) {
      throw new Error(`Google-kontoen har ikke givet tilladelse til dette. ${GOOGLE_RECONNECT} og sæt flueben ved alle tilladelser.`);
    }
    if (status === 404) throw new Error(`Google fandt ikke det ønskede (${errorMessage(err)}).`);
    throw new Error(`Google-fejl (${status}): ${errorMessage(err)}`);
  }
}

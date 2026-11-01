import { createHmac, timingSafeEqual } from "node:crypto";
import { WebAPIPlatformError, WebClient } from "@slack/web-api";
import { requireEnv } from "../../lib/env.js";
import { getLatestSlackToken, upsertSlackToken } from "../../db/supabase.js";
import { logWarning } from "../../lib/log.js";

// User scopes (ikke bot scopes): search:read findes kun som user scope.
export const SLACK_USER_SCOPES = ["channels:history", "channels:read", "chat:write", "search:read", "users:read"];
export const SLACK_CALLBACK_PATH = "/auth/slack/callback";
export const SLACK_NOT_CONFIGURED = "Ingen Slack-forbindelse. Forbind Slack via Forbindelser i topmenuen, eller brug connect_service for at få et forbindelseslink.";
const STATE_TTL_MS = 10 * 60 * 1000;

// --- Signeret state (som google/auth.ts): overlever på tværs af Fly-maskiner uden lager ---

interface SlackState {
  userId: string;
  // Sat når forbindelsen startes fra MCP-loginets connection-side (/oauth/connect).
  pending?: string;
  exp: number;
}

function stateKey(): Buffer {
  return createHmac("sha256", requireEnv("SLACK_CLIENT_SECRET")).update("slack-oauth-state").digest();
}

function signState(data: SlackState): string {
  const payload = Buffer.from(JSON.stringify(data)).toString("base64url");
  return `${payload}.${createHmac("sha256", stateKey()).update(payload).digest("base64url")}`;
}

export function verifySlackState(value: string): SlackState | null {
  const [payload, signature] = value.split(".");
  if (!payload || !signature) return null;

  const expected = Buffer.from(createHmac("sha256", stateKey()).update(payload).digest("base64url"));
  const actual = Buffer.from(signature);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;

  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString()) as SlackState;
    return typeof data.userId === "string" && data.exp > Date.now() ? data : null;
  } catch (err) {
    // Signaturen passede, men indholdet kunne ikke læses; tokenet afvises. Indholdet logges ikke.
    logWarning("Slack-state med gyldig signatur kunne ikke læses", err);
    return null;
  }
}

// --- OAuth ---

export function getSlackAuthUrl(userId: string, serverUrl: string, pending?: string): string {
  const url = new URL("https://slack.com/oauth/v2/authorize");
  url.searchParams.set("client_id", requireEnv("SLACK_CLIENT_ID"));
  url.searchParams.set("user_scope", SLACK_USER_SCOPES.join(","));
  url.searchParams.set("redirect_uri", `${serverUrl}${SLACK_CALLBACK_PATH}`);
  url.searchParams.set("state", signState({ userId, pending, exp: Date.now() + STATE_TTL_MS }));
  return url.href;
}

export async function exchangeSlackCode(
  code: string,
  redirectUri: string,
): Promise<{ accessToken: string; teamId: string; teamName: string | null }> {
  const result = await new WebClient().oauth.v2.access({
    client_id: requireEnv("SLACK_CLIENT_ID"),
    client_secret: requireEnv("SLACK_CLIENT_SECRET"),
    code,
    redirect_uri: redirectUri,
  });

  const accessToken = result.authed_user?.access_token;
  const teamId = result.team?.id;
  if (!accessToken || !teamId) {
    throw new Error("Slack returnerede intet user token – er scopes sat under User Token Scopes?");
  }
  return { accessToken, teamId, teamName: result.team?.name ?? null };
}

// --- Tokens ---

export async function getSlackToken(userId: string): Promise<string | null> {
  return (await getLatestSlackToken(userId))?.accessToken ?? null;
}

export async function getSlackConnection(userId: string): Promise<{ teamId: string; teamName: string | null } | null> {
  const row = await getLatestSlackToken(userId);
  return row ? { teamId: row.teamId, teamName: row.teamName } : null;
}

export async function saveSlackToken(userId: string, teamId: string, teamName: string | null, accessToken: string): Promise<void> {
  await upsertSlackToken({ userId, teamId, teamName, accessToken });
}

export function createSlackClient(token: string): WebClient {
  // Få retries: et tool-kald skal hellere fejle hurtigt end hænge på rate limits.
  return new WebClient(token, { retryConfig: { retries: 2 }, timeout: 15_000 });
}

// Kører fn med brugerens Slack-klient; kaster SLACK_NOT_CONFIGURED hvis brugeren ikke har forbundet Slack.
export async function withSlackClient(userId: string, fn: (client: WebClient) => Promise<string>): Promise<string> {
  const token = await getSlackToken(userId);
  if (!token) throw new Error(SLACK_NOT_CONFIGURED);

  try {
    return await fn(createSlackClient(token));
  } catch (err) {
    if (err instanceof WebAPIPlatformError) {
      const code = err.data.error;
      if (code === "token_revoked" || code === "invalid_auth" || code === "account_inactive" || code === "token_expired") {
        throw new Error(`Slack-forbindelsen virker ikke længere (${code}). Forbind igen via Forbindelser i topmenuen, eller brug connect_service for at få et forbindelseslink.`);
      }
      if (code === "missing_scope") {
        const needed = (err.data as { needed?: string }).needed;
        throw new Error(`Slack-appen mangler en tilladelse (${needed ?? "ukendt scope"}).`);
      }
      throw new Error(`Slack-fejl: ${code}`);
    }
    throw err;
  }
}

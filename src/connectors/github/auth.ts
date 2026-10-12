import { createHmac, timingSafeEqual } from "node:crypto";
import { requireEnv, SERVER_URL } from "../../lib/env.js";
import { supabase } from "../../db/supabase.js";

// repo giver læse- og skriveadgang til private repos (nødvendigt for issues og kodesøgning).
export const GITHUB_SCOPES = ["repo", "read:org", "read:user"];
export const GITHUB_CALLBACK_PATH = "/auth/github/callback";
export const GITHUB_NOT_CONNECTED = "Ingen GitHub-forbindelse. Forbind din GitHub-konto via Forbindelser i topmenuen, eller brug connect_service for at få et forbindelseslink.";
const GITHUB_RECONNECT = `Forbind igen via ${SERVER_URL}/auth/github/login.`;
const API = "https://api.github.com";
const STATE_TTL_MS = 10 * 60 * 1000;

// --- Signeret state (som Slack og Google): overlever på tværs af Fly-maskiner uden lager ---

interface GitHubState {
  userId: string;
  // Sat når forbindelsen startes fra MCP-loginets connection-side (/oauth/connect).
  pending?: string;
  exp: number;
}

function stateKey(): Buffer {
  return createHmac("sha256", requireEnv("GITHUB_CLIENT_SECRET")).update("github-oauth-state").digest();
}

function signState(data: GitHubState): string {
  const payload = Buffer.from(JSON.stringify(data)).toString("base64url");
  return `${payload}.${createHmac("sha256", stateKey()).update(payload).digest("base64url")}`;
}

export function verifyGitHubState(value: string): GitHubState | null {
  const [payload, signature] = value.split(".");
  if (!payload || !signature) return null;

  const expected = Buffer.from(createHmac("sha256", stateKey()).update(payload).digest("base64url"));
  const actual = Buffer.from(signature);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;

  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString()) as GitHubState;
    return typeof data.userId === "string" && data.exp > Date.now() ? data : null;
  } catch {
    return null;
  }
}

// --- OAuth ---

export function getGitHubAuthUrl(userId: string, serverUrl: string, pending?: string): string {
  const url = new URL("https://github.com/login/oauth/authorize");
  url.searchParams.set("client_id", requireEnv("GITHUB_CLIENT_ID"));
  url.searchParams.set("scope", GITHUB_SCOPES.join(" "));
  url.searchParams.set("redirect_uri", `${serverUrl}${GITHUB_CALLBACK_PATH}`);
  url.searchParams.set("state", signState({ userId, pending, exp: Date.now() + STATE_TTL_MS }));
  return url.href;
}

export async function exchangeGitHubCode(code: string): Promise<string> {
  const response = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: requireEnv("GITHUB_CLIENT_ID"),
      client_secret: requireEnv("GITHUB_CLIENT_SECRET"),
      code,
      redirect_uri: `${SERVER_URL}${GITHUB_CALLBACK_PATH}`,
    }),
  });
  // GitHub svarer 200 med { error } ved fx en udløbet code.
  const data = (await response.json().catch(() => ({}))) as { access_token?: string; error?: string; error_description?: string };
  if (!response.ok || !data.access_token) {
    throw new Error(`GitHub returnerede intet access token: ${data.error_description ?? data.error ?? response.status}`);
  }
  return data.access_token;
}

export async function getGitHubUsername(accessToken: string): Promise<string> {
  const user = await githubRequest<{ login?: string }>(accessToken, "/user");
  if (!user.login) throw new Error("Kunne ikke hente GitHub-brugernavn");
  return user.login;
}

// --- Tokens (github_tokens). GitHub OAuth-tokens udløber ikke, så der er ingen fornyelse ---

export async function saveGitHubToken(userId: string, accessToken: string, username: string): Promise<void> {
  const { error } = await supabase()
    .from("github_tokens")
    .upsert({ user_id: userId, access_token: accessToken, username }, { onConflict: "user_id" });
  if (error) throw new Error(`Kunne ikke gemme GitHub-token: ${error.message}`);
}

export async function getGitHubToken(userId: string): Promise<string | null> {
  const { data, error } = await supabase().from("github_tokens").select("access_token").eq("user_id", userId).maybeSingle();
  if (error) throw new Error(`Kunne ikke hente GitHub-token: ${error.message}`);
  return data?.access_token ?? null;
}

// --- API ---

export class GitHubApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "GitHubApiError";
  }
}

export async function githubRequest<T>(
  accessToken: string,
  path: string,
  init: { method?: string; body?: unknown; accept?: string } = {},
): Promise<T> {
  const response = await fetch(`${API}${path}`, {
    method: init.method ?? "GET",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: init.accept ?? "application/vnd.github+json",
      "User-Agent": "G&A-Consulting",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    const data = (await response.json().catch(() => ({}))) as { message?: string };
    throw new GitHubApiError(response.status, data.message ?? response.statusText);
  }
  return (await response.json()) as T;
}

// Kører fn med brugerens GitHub-token; kaster GITHUB_NOT_CONNECTED hvis brugeren ikke har forbundet GitHub.
export async function withGitHubToken(userId: string, fn: (token: string) => Promise<string>): Promise<string> {
  const token = await getGitHubToken(userId);
  if (!token) throw new Error(GITHUB_NOT_CONNECTED);

  try {
    return await fn(token);
  } catch (err) {
    if (!(err instanceof GitHubApiError)) throw err;
    if (err.status === 401) throw new Error(`GitHub-forbindelsen virker ikke længere. ${GITHUB_RECONNECT}`);
    // GitHub svarer 404 (ikke 403) på private repos, brugeren ikke har adgang til.
    if (err.status === 404) throw new Error("GitHub fandt det ikke – findes repoet, og har din konto adgang til det?");
    if (err.status === 403 || err.status === 429) throw new Error(`GitHub afviste anmodningen (${err.message}). Det kan skyldes rate limit eller manglende adgang.`);
    throw new Error(`GitHub-fejl (${err.status}): ${err.message}`);
  }
}

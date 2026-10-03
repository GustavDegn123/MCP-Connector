import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express, { Router, type Request, type Response } from "express";
import type { OAuthMetadata } from "@modelcontextprotocol/server";
import { requireEnv, SERVER_URL } from "./env.js";
import { getUserByEmail, hasAccess } from "./users.js";
import { createMsalClient, SCOPES as MICROSOFT_SCOPES, toTokenSet } from "./graph.js";
import { exchangeGoogleCode, getGoogleIdentityAuthUrl, saveGoogleTokens } from "./google.js";
import {
  createClient,
  createCode,
  createMcpToken,
  deleteMcpToken,
  getClient,
  getCode,
  getMcpToken,
  markCodeUsed,
  upsertTokens,
} from "./supabase.js";

const PROVIDER = "outlook";
const MICROSOFT_CALLBACK = `${SERVER_URL}/oauth/callback`;
const GOOGLE_CALLBACK = `${SERVER_URL}/oauth/callback/google`;
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public");

const SCOPES = ["outlook"];
// Refresh tokens ligger i mcp_tokens ved siden af access tokens; denne scope adskiller dem.
export const REFRESH_SCOPE = "mcp:refresh";

const STATE_TTL_MS = 10 * 60 * 1000;
const CODE_TTL_MS = 10 * 60 * 1000;
const ACCESS_TOKEN_TTL_S = 3600;
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 3600 * 1000;

// Serveres af mcpAuthMetadataRouter på /.well-known/oauth-authorization-server.
export const oauthMetadata: OAuthMetadata = {
  issuer: SERVER_URL,
  authorization_endpoint: `${SERVER_URL}/oauth/authorize`,
  token_endpoint: `${SERVER_URL}/oauth/token`,
  registration_endpoint: `${SERVER_URL}/oauth/register`,
  response_types_supported: ["code"],
  grant_types_supported: ["authorization_code", "refresh_token"],
  code_challenge_methods_supported: ["S256"],
  token_endpoint_auth_methods_supported: ["client_secret_post", "none"],
  scopes_supported: SCOPES,
};

// Det, vi skal huske fra Claudes /oauth/authorize til Microsofts /oauth/callback.
type LoginProvider = "microsoft" | "google";

interface PendingAuthorization {
  clientId: string;
  redirectUri: string;
  state?: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  provider: LoginProvider;
  exp: number;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

// State til Microsoft er signeret i stedet for gemt, så den overlever på tværs af
// Fly-maskiner og suspend – og ikke kan forfalskes med en fremmed redirect_uri.
function stateKey(): Buffer {
  return createHash("sha256").update(`oauth-state:${requireEnv("AZURE_CLIENT_SECRET")}`).digest();
}

function signState(data: PendingAuthorization): string {
  const payload = Buffer.from(JSON.stringify(data)).toString("base64url");
  const signature = createHmac("sha256", stateKey()).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

function verifyState(value: string): PendingAuthorization | null {
  const [payload, signature] = value.split(".");
  if (!payload || !signature) return null;

  const expected = createHmac("sha256", stateKey()).update(payload).digest("base64url");
  if (!safeEqual(signature, expected)) return null;

  const data = JSON.parse(Buffer.from(payload, "base64url").toString()) as PendingAuthorization;
  return data.exp > Date.now() ? data : null;
}

function redirectWith(res: Response, redirectUri: string, params: Record<string, string | undefined>): void {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  res.redirect(url.href);
}

async function pendingAuthorizationFromRequest(req: Request, res: Response): Promise<PendingAuthorization | null> {
  const clientId = str(req.query.client_id);
  const redirectUri = str(req.query.redirect_uri);
  const state = str(req.query.state);

  // Uden gyldig klient + redirect_uri må vi ikke redirecte nogen steder hen.
  const client = clientId ? await getClient(clientId) : null;
  if (!client) {
    res.status(400).type("text").send("Ukendt client_id.");
    return null;
  }
  if (!redirectUri || !client.redirectUris.includes(redirectUri)) {
    res.status(400).type("text").send("redirect_uri matcher ikke klientens registrerede URIs.");
    return null;
  }

  if (str(req.query.response_type) !== "code") {
    redirectWith(res, redirectUri, { error: "unsupported_response_type", state });
    return null;
  }

  const codeChallenge = str(req.query.code_challenge);
  const codeChallengeMethod = str(req.query.code_challenge_method);
  if (!codeChallenge || codeChallengeMethod !== "S256") {
    redirectWith(res, redirectUri, {
      error: "invalid_request",
      error_description: "PKCE med code_challenge_method=S256 er påkrævet",
      state,
    });
    return null;
  }

  return {
    clientId: client.clientId,
    redirectUri,
    state,
    codeChallenge,
    codeChallengeMethod,
    provider: "microsoft",
    exp: Date.now() + STATE_TTL_MS,
  };
}

async function createMcpAuthorizationCode(pending: PendingAuthorization, userId: string): Promise<string> {
  const code = randomUUID();
  await createCode({
    code,
    clientId: pending.clientId,
    userId,
    redirectUri: pending.redirectUri,
    codeChallenge: pending.codeChallenge,
    codeChallengeMethod: pending.codeChallengeMethod,
    expiresAt: new Date(Date.now() + CODE_TTL_MS),
  });
  return code;
}

async function ensureAuthorizedEmail(res: Response, pending: PendingAuthorization, email: string): Promise<boolean> {
  const user = await getUserByEmail(email);
  if (!hasAccess(user)) {
    console.warn(`Afvist login fra: ${email}`);
    redirectWith(res, pending.redirectUri, {
      error: "access_denied",
      error_description: "Email not authorized",
      state: pending.state,
    });
    return false;
  }
  return true;
}

async function getGoogleEmail(accessToken: string): Promise<string> {
  const response = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok) throw new Error(`Kunne ikke hente Google userinfo (${response.status})`);
  const profile = (await response.json()) as { email?: unknown; verified_email?: unknown };
  const email = typeof profile.email === "string" ? profile.email.toLowerCase() : undefined;
  if (!email) throw new Error("Kunne ikke finde brugerens email i Google-svaret");
  return email;
}

function tokenError(res: Response, status: number, error: string, description: string): void {
  res.status(status).json({ error, error_description: description });
}

function isAllowedRedirectUri(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    const isLocalhost = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    return url.protocol === "https:" || (url.protocol === "http:" && isLocalhost);
  } catch {
    return false;
  }
}

// client_secret_post, med client_secret_basic som ekstra tolerance.
function clientCredentials(req: Request, body: Record<string, unknown>) {
  const header = req.headers.authorization;
  if (header?.startsWith("Basic ")) {
    const decoded = Buffer.from(header.slice(6), "base64").toString();
    const sep = decoded.indexOf(":");
    if (sep > 0) {
      return {
        clientId: decodeURIComponent(decoded.slice(0, sep)),
        clientSecret: decodeURIComponent(decoded.slice(sep + 1)),
      };
    }
  }
  return { clientId: str(body.client_id), clientSecret: str(body.client_secret) };
}

async function issueTokens(res: Response, clientId: string, userId: string): Promise<void> {
  const accessToken = randomUUID();
  const refreshToken = randomUUID();

  await createMcpToken({
    token: accessToken,
    clientId,
    userId,
    scopes: SCOPES,
    expiresAt: new Date(Date.now() + ACCESS_TOKEN_TTL_S * 1000),
  });
  await createMcpToken({
    token: refreshToken,
    clientId,
    userId,
    scopes: [REFRESH_SCOPE],
    expiresAt: new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
  });

  res.json({
    access_token: accessToken,
    token_type: "bearer",
    expires_in: ACCESS_TOKEN_TTL_S,
    refresh_token: refreshToken,
    scope: SCOPES.join(" "),
  });
}

export const oauthRouter = Router();

oauthRouter.post("/oauth/register", async (req, res, next) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const redirectUris = body.redirect_uris;

    if (!Array.isArray(redirectUris) || redirectUris.length === 0 || !redirectUris.every(isAllowedRedirectUri)) {
      tokenError(res, 400, "invalid_redirect_uri", "redirect_uris skal være en liste af https-URLer (eller http://localhost)");
      return;
    }

    const requestedAuthMethod = str(body.token_endpoint_auth_method);
    const authMethod = requestedAuthMethod === "none" ? "none" : "client_secret_post";

    const client = {
      clientId: randomUUID(),
      clientSecret: randomUUID(),
      redirectUris,
      clientName: str(body.client_name) ?? null,
    };
    await createClient(client);

    res.status(201).json({
      client_id: client.clientId,
      client_secret: client.clientSecret,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_secret_expires_at: 0,
      redirect_uris: client.redirectUris,
      client_name: client.clientName ?? undefined,
      token_endpoint_auth_method: authMethod,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    });
  } catch (err) {
    next(err);
  }
});

oauthRouter.get("/oauth/authorize", async (req, res, next) => {
  try {
    const pending = await pendingAuthorizationFromRequest(req, res);
    if (!pending) return;
    res.sendFile(path.join(PUBLIC_DIR, "oauth-login.html"));
  } catch (err) {
    next(err);
  }
});

oauthRouter.get("/oauth/authorize/microsoft", async (req, res, next) => {
  try {
    const pending = await pendingAuthorizationFromRequest(req, res);
    if (!pending) return;
    pending.provider = "microsoft";

    const url = await createMsalClient().getAuthCodeUrl({
      scopes: MICROSOFT_SCOPES,
      redirectUri: MICROSOFT_CALLBACK,
      responseMode: "query",
      state: signState(pending),
    });
    res.redirect(url);
  } catch (err) {
    next(err);
  }
});

oauthRouter.get("/oauth/authorize/google", async (req, res, next) => {
  try {
    const pending = await pendingAuthorizationFromRequest(req, res);
    if (!pending) return;
    pending.provider = "google";
    res.redirect(getGoogleIdentityAuthUrl(signState(pending), GOOGLE_CALLBACK));
  } catch (err) {
    next(err);
  }
});

oauthRouter.get("/oauth/callback", async (req, res, next) => {
  try {
    const rawState = str(req.query.state);
    const pending = rawState ? verifyState(rawState) : null;
    if (!pending) {
      res.status(400).type("text").send("Ugyldig eller udløbet login-anmodning. Start forfra fra Claude.");
      return;
    }
    if (pending.provider !== "microsoft") {
      res.status(400).type("text").send("Forkert callback til login-provider.");
      return;
    }

    const microsoftCode = str(req.query.code);
    if (!microsoftCode) {
      redirectWith(res, pending.redirectUri, {
        error: "access_denied",
        error_description: str(req.query.error_description) ?? str(req.query.error) ?? "Login blev afbrudt",
        state: pending.state,
      });
      return;
    }

    const msal = createMsalClient();
    const result = await msal.acquireTokenByCode({
      code: microsoftCode,
      scopes: MICROSOFT_SCOPES,
      redirectUri: MICROSOFT_CALLBACK,
    });
    const tokens = toTokenSet(msal, result);

    const claims = result?.idTokenClaims as { email?: string } | undefined;
    const email = (claims?.email ?? result?.account?.username)?.toLowerCase();
    if (!email) throw new Error("Kunne ikke finde brugerens email i Microsoft-svaret");

    // Adgang styres af users-tabellen (invite-only); Microsoft-kontoens email skal være inviteret og aktiv.
    if (!(await ensureAuthorizedEmail(res, pending, email))) return;

    await upsertTokens(email, PROVIDER, tokens.accessToken, tokens.refreshToken, tokens.expiresAt);

    const code = await createMcpAuthorizationCode(pending, email);

    redirectWith(res, pending.redirectUri, { code, state: pending.state });
  } catch (err) {
    next(err);
  }
});

oauthRouter.get("/oauth/callback/google", async (req, res, next) => {
  try {
    const rawState = str(req.query.state);
    const pending = rawState ? verifyState(rawState) : null;
    if (!pending) {
      res.status(400).type("text").send("Ugyldig eller udløbet login-anmodning. Start forfra fra Claude.");
      return;
    }
    if (pending.provider !== "google") {
      res.status(400).type("text").send("Forkert callback til login-provider.");
      return;
    }

    const googleCode = str(req.query.code);
    if (!googleCode) {
      redirectWith(res, pending.redirectUri, {
        error: "access_denied",
        error_description: str(req.query.error_description) ?? str(req.query.error) ?? "Login blev afbrudt",
        state: pending.state,
      });
      return;
    }

    const tokens = await exchangeGoogleCode(googleCode, GOOGLE_CALLBACK);
    const email = await getGoogleEmail(tokens.accessToken);
    if (!(await ensureAuthorizedEmail(res, pending, email))) return;

    // Gem Google API-tokens under samme email som MCP-tokenets userId, så Google-tools finder dem.
    await saveGoogleTokens(email, tokens.accessToken, tokens.refreshToken, tokens.expiresAt);
    if (tokens.missingScopes.length) console.warn(`Google-login for ${email} mangler scopes: ${tokens.missingScopes.join(", ")}`);

    const code = await createMcpAuthorizationCode(pending, email);
    redirectWith(res, pending.redirectUri, { code, state: pending.state });
  } catch (err) {
    next(err);
  }
});

oauthRouter.post("/oauth/token", express.urlencoded({ extended: false }), async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    const body = (req.body ?? {}) as Record<string, unknown>;

    const { clientId, clientSecret } = clientCredentials(req, body);
    const client = clientId ? await getClient(clientId) : null;
    // client_secret er valgfri (public clients bruger kun PKCE), men skal passe hvis den sendes.
    if (!client || (clientSecret !== undefined && !safeEqual(clientSecret, client.clientSecret ?? ""))) {
      tokenError(res, 401, "invalid_client", "Ukendt klient eller forkert client_secret");
      return;
    }

    const grantType = str(body.grant_type);

    if (grantType === "authorization_code") {
      const code = str(body.code);
      const codeVerifier = str(body.code_verifier);
      const record = code ? await getCode(code) : null;

      if (!record || record.used || record.expiresAt.getTime() <= Date.now()) {
        tokenError(res, 400, "invalid_grant", "Ugyldig, brugt eller udløbet code");
        return;
      }
      if (record.clientId !== client.clientId || record.redirectUri !== str(body.redirect_uri)) {
        tokenError(res, 400, "invalid_grant", "client_id eller redirect_uri matcher ikke");
        return;
      }
      if (!codeVerifier || !record.codeChallenge) {
        tokenError(res, 400, "invalid_grant", "code_verifier mangler");
        return;
      }
      const challenge = createHash("sha256").update(codeVerifier).digest("base64url");
      if (!safeEqual(challenge, record.codeChallenge)) {
        tokenError(res, 400, "invalid_grant", "PKCE-verifikation fejlede");
        return;
      }
      if (!(await markCodeUsed(record.code))) {
        tokenError(res, 400, "invalid_grant", "Code er allerede brugt");
        return;
      }

      await issueTokens(res, client.clientId, record.userId);
      return;
    }

    if (grantType === "refresh_token") {
      const refreshToken = str(body.refresh_token);
      const record = refreshToken ? await getMcpToken(refreshToken) : null;

      if (
        !record ||
        !record.scopes.includes(REFRESH_SCOPE) ||
        record.clientId !== client.clientId ||
        record.expiresAt.getTime() <= Date.now()
      ) {
        tokenError(res, 400, "invalid_grant", "Ugyldigt eller udløbet refresh token");
        return;
      }
      // Rotation: det gamle refresh token kan kun bruges én gang.
      if (!(await deleteMcpToken(record.token))) {
        tokenError(res, 400, "invalid_grant", "Refresh token er allerede brugt");
        return;
      }

      await issueTokens(res, client.clientId, record.userId);
      return;
    }

    tokenError(res, 400, "unsupported_grant_type", "grant_type skal være authorization_code eller refresh_token");
  } catch (err) {
    next(err);
  }
});

import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express, { Router, type Request, type Response } from "express";
import type { OAuthMetadata } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { SERVER_URL } from "../lib/env.js";
import { sendLoginCode, verifyLoginCode } from "./email-otp.js";
import { getSessionUser, setSessionCookie } from "./session.js";
import { getConnectorStatus, getUserByEmail, hasAccess, normalizeEmail, updateLastLogin, type User } from "../db/users.js";
import {
  consumeOAuthPending,
  createClient,
  createCode,
  createMcpToken,
  createOAuthPending,
  deleteMcpToken,
  deleteOAuthPending,
  getClient,
  getCode,
  getMcpToken,
  getOAuthPending,
  markCodeUsed,
  type OAuthParams,
  type OAuthPending,
} from "../db/supabase.js";

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "public");

const SCOPES = ["outlook"];
// Refresh tokens ligger i mcp_tokens ved siden af access tokens; denne scope adskiller dem.
export const REFRESH_SCOPE = "mcp:refresh";

// Gyldighed for en login-anmodning, til koden fra mailen er indtastet.
const LOGIN_CODE_TTL_MS = 15 * 60 * 1000;
// Efter login: tid til at forbinde services, før brugeren skal starte forfra fra Claude.
const CONNECT_TTL_MS = 60 * 60 * 1000;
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

function str(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

// Kun en hash gemmes i oauth_pending, så et læk af tabellen ikke giver brugbare login-links.
function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

// Pending-tokens er UUID'er; alt andet afvises før databaseopslag og før det sættes i en URL.
export function isPendingToken(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

export function connectPageUrl(pending: string, status?: Record<string, string>): string {
  const url = new URL("/oauth/connect", SERVER_URL);
  url.searchParams.set("pending", pending);
  for (const [key, value] of Object.entries(status ?? {})) url.searchParams.set(key, value);
  return `${url.pathname}${url.search}`;
}

function redirectWith(res: Response, redirectUri: string, params: Record<string, string | undefined>): void {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  res.redirect(url.href);
}

type ParamsResult = { ok: true; params: OAuthParams } | { ok: false; status: number; message: string; redirect?: { error: string; description?: string } };

// Validerer Claudes authorize-parametre – både ved GET /oauth/authorize og når formen POSTes tilbage.
async function validateOAuthParams(input: Record<string, unknown>, requireResponseType: boolean): Promise<ParamsResult> {
  const clientId = str(input.client_id);
  const redirectUri = str(input.redirect_uri);

  // Uden gyldig klient + redirect_uri må vi ikke redirecte nogen steder hen.
  const client = clientId ? await getClient(clientId) : null;
  if (!client) return { ok: false, status: 400, message: "Ukendt client_id." };
  if (!redirectUri || !client.redirectUris.includes(redirectUri)) {
    return { ok: false, status: 400, message: "redirect_uri matcher ikke klientens registrerede URIs." };
  }

  const params: OAuthParams = {
    clientId: client.clientId,
    redirectUri,
    state: str(input.state),
    codeChallenge: str(input.code_challenge) ?? "",
    codeChallengeMethod: str(input.code_challenge_method) ?? "",
    scope: str(input.scope),
  };

  if (requireResponseType && str(input.response_type) !== "code") {
    return { ok: false, status: 400, message: "response_type skal være code.", redirect: { error: "unsupported_response_type" } };
  }
  if (!params.codeChallenge || params.codeChallengeMethod !== "S256") {
    return {
      ok: false,
      status: 400,
      message: "PKCE med code_challenge_method=S256 er påkrævet.",
      redirect: { error: "invalid_request", description: "PKCE med code_challenge_method=S256 er påkrævet" },
    };
  }
  return { ok: true, params };
}

async function createMcpAuthorizationCode(params: OAuthParams, userId: string): Promise<string> {
  const code = randomUUID();
  await createCode({
    code,
    clientId: params.clientId,
    userId,
    redirectUri: params.redirectUri,
    codeChallenge: params.codeChallenge,
    codeChallengeMethod: params.codeChallengeMethod,
    expiresAt: new Date(Date.now() + CODE_TTL_MS),
  });
  return code;
}

// Afslutter MCP-login: sletter anmodningen (engangs) og sender brugeren tilbage til Claude med en auth code.
async function completeAuthorization(res: Response, pendingToken: string, email: string): Promise<void> {
  const pending = await deleteOAuthPending(hashToken(pendingToken));
  if (!pending || pending.email !== email) {
    res.status(400).type("text").send("Login-anmodningen er udløbet eller allerede brugt. Start forfra fra Claude.");
    return;
  }
  const code = await createMcpAuthorizationCode(pending.params, pending.email);
  redirectWith(res, pending.params.redirectUri, { code, state: pending.params.state });
}

export async function connectionStatus(email: string): Promise<{ outlook: boolean; google: boolean; slack: boolean; github: boolean; economic: boolean; resights: boolean; dinero: boolean }> {
  const status = (await getConnectorStatus([email])).get(email);
  return {
    outlook: Boolean(status?.outlook),
    google: Boolean(status?.google.connected),
    slack: Boolean(status?.slack.connected),
    github: Boolean(status?.github.connected),
    economic: Boolean(status?.economic.connected),
    resights: Boolean(status?.resights.connected),
    dinero: Boolean(status?.dinero.connected),
  };
}

// Connection-siden og dens API kræver både pending-token og en session for samme email –
// ellers kunne en, der kender pending-URL'en, koble sine egne konti på en andens login.
export async function pendingForSession(req: Request): Promise<{ user: User; pending: OAuthPending; token: string } | null> {
  const token = req.query.pending;
  if (!isPendingToken(token)) return null;
  const user = await getSessionUser(req);
  if (!user) return null;
  const pending = await getOAuthPending(hashToken(token));
  if (!pending || pending.email !== user.email) return null;
  return { user, pending, token };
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

// --- Login (identitet) med engangskode på mail via Supabase Auth ---

// Viser email-login; oauth-login.html lægger Claudes parametre i skjulte felter fra query-strengen.
oauthRouter.get("/oauth/authorize", async (req, res, next) => {
  try {
    const result = await validateOAuthParams(req.query, true);
    if (!result.ok) {
      if (result.redirect) {
        redirectWith(res, str(req.query.redirect_uri)!, {
          error: result.redirect.error,
          error_description: result.redirect.description,
          state: str(req.query.state),
        });
      } else {
        res.status(result.status).type("text").send(result.message);
      }
      return;
    }
    res.sendFile(path.join(PUBLIC_DIR, "oauth-login.html"));
  } catch (err) {
    next(err);
  }
});

const sendMagicLinkSchema = z.object({ email: z.email().max(320) });

oauthRouter.post("/oauth/send-magic-link", async (req, res, next) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const parsed = sendMagicLinkSchema.safeParse(body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Skriv en gyldig email." });
      return;
    }
    const result = await validateOAuthParams(body, false);
    if (!result.ok) {
      res.status(400).json({ success: false, message: `${result.message} Start forfra fra Claude.` });
      return;
    }

    const user = await getUserByEmail(parsed.data.email);
    if (!hasAccess(user)) {
      res.json({ success: false, message: "Ingen adgang" });
      return;
    }

    const sent = await sendLoginCode(user.email);
    if (!sent.ok) {
      const message = sent.reason === "rate_limited"
        ? "Der er sendt for mange koder. Vent lidt, og prøv igen."
        : "Koden kunne ikke sendes. Kontakt din administrator.";
      res.status(sent.reason === "rate_limited" ? 429 : 502).json({ success: false, message });
      return;
    }

    // Pending-tokenet holdes af browseren; det kan først bruges, når koden fra mailen er verificeret.
    const token = randomUUID();
    await createOAuthPending(hashToken(token), user.email, result.params, new Date(Date.now() + LOGIN_CODE_TTL_MS));
    res.json({ success: true, pending: token });
  } catch (err) {
    next(err);
  }
});

// Forkerte koder pr. login-anmodning; derefter skal brugeren starte forfra. In-memory er nok med én instans.
const MAX_CODE_ATTEMPTS = 5;
const failedCodeAttempts = new Map<string, { count: number; expiresAt: number }>();

function registerFailedAttempt(tokenHash: string): number {
  const now = Date.now();
  for (const [key, entry] of failedCodeAttempts) {
    if (entry.expiresAt <= now) failedCodeAttempts.delete(key);
  }
  const entry = failedCodeAttempts.get(tokenHash) ?? { count: 0, expiresAt: now + LOGIN_CODE_TTL_MS };
  entry.count += 1;
  failedCodeAttempts.set(tokenHash, entry);
  return entry.count;
}

const verifyCodeSchema = z.object({
  email: z.email().max(320),
  pending: z.string().refine(isPendingToken),
  code: z.string().trim().regex(/^\d{6,10}$/),
});

oauthRouter.post("/oauth/verify-code", async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    const parsed = verifyCodeSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Skriv koden fra mailen." });
      return;
    }
    const { email, pending: token, code } = parsed.data;
    const tokenHash = hashToken(token);

    if ((failedCodeAttempts.get(tokenHash)?.count ?? 0) >= MAX_CODE_ATTEMPTS) {
      res.status(400).json({ success: false, restart: true, message: "For mange forkerte forsøg. Start forfra fra Claude." });
      return;
    }
    if (!(await verifyLoginCode(email, code))) {
      const attempts = registerFailedAttempt(tokenHash);
      const restart = attempts >= MAX_CODE_ATTEMPTS;
      res.status(400).json({
        success: false,
        restart,
        message: restart ? "For mange forkerte forsøg. Start forfra fra Claude." : "Koden er forkert eller udløbet.",
      });
      return;
    }
    failedCodeAttempts.delete(tokenHash);

    // Koden beviser ejerskab af emailen; anmodningen skal være oprettet for netop den email.
    const pending = await consumeOAuthPending(tokenHash, new Date(Date.now() + CONNECT_TTL_MS));
    if (!pending || normalizeEmail(pending.email) !== normalizeEmail(email)) {
      res.status(400).json({ success: false, restart: true, message: "Login-anmodningen er udløbet eller allerede brugt. Start forfra fra Claude." });
      return;
    }

    const user = await getUserByEmail(pending.email);
    if (!hasAccess(user)) {
      res.status(403).json({ success: false, restart: true, message: "Denne email har ikke adgang. Kontakt din administrator." });
      return;
    }

    // Sessionen bruges af connection-siden og connect-routes under /auth.
    setSessionCookie(res, user.email, user.orgId);
    await updateLastLogin(user.email);

    // Browseren navigerer selv videre, så redirecten tilbage til Claude sker top-level og ikke inde i fetch.
    const status = await connectionStatus(user.email);
    const hasConnection = status.outlook || status.google || status.slack || status.github;
    res.json({ success: true, redirect: hasConnection ? `/oauth/complete?pending=${token}` : connectPageUrl(token) });
  } catch (err) {
    next(err);
  }
});

// --- Connections efter login ---

oauthRouter.get("/oauth/connect", async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    if (!(await pendingForSession(req))) {
      res.status(400).type("text").send("Login-anmodningen er udløbet eller tilhører en anden bruger. Start forfra fra Claude.");
      return;
    }
    res.sendFile(path.join(PUBLIC_DIR, "oauth-connect.html"));
  } catch (err) {
    next(err);
  }
});

oauthRouter.get("/oauth/complete", async (req, res, next) => {
  try {
    const session = await pendingForSession(req);
    if (!session) {
      res.status(400).type("text").send("Login-anmodningen er udløbet eller tilhører en anden bruger. Start forfra fra Claude.");
      return;
    }
    await completeAuthorization(res, session.token, session.user.email);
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

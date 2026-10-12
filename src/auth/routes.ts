import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express, { Router, type Request, type Response } from "express";
import { CryptoProvider } from "@azure/msal-node";
import * as z from "zod/v4";
import { createMsalClient, SCOPES, toTokenSet } from "../connectors/microsoft/auth.js";
import { verifyMagicLink } from "./magic-link.js";
import { upsertTokens } from "../db/supabase.js";
import { requireEnv, SERVER_URL } from "../lib/env.js";
import { clearSessionCookie, getSessionUser, setSessionCookie } from "./session.js";
import { exchangeSlackCode, getSlackAuthUrl, saveSlackToken, SLACK_CALLBACK_PATH, verifySlackState } from "../connectors/slack/auth.js";
import { exchangeGoogleCode, getGoogleAuthUrl, saveGoogleTokens, verifyGoogleState } from "../connectors/google/auth.js";
import { exchangeGitHubCode, getGitHubAuthUrl, getGitHubUsername, saveGitHubToken, verifyGitHubState } from "../connectors/github/auth.js";
import {
  ECONOMIC_STATE_COOKIE,
  ECONOMIC_STATE_TTL_MS,
  getEconomicInstallUrl,
  saveEconomicGrant,
  signEconomicState,
  verifyEconomicState,
} from "../connectors/economic/auth.js";
import { loginResights, saveResightsConnection, tokensFromRefreshToken } from "../connectors/resights/auth.js";
import { saveDineroConnection } from "../connectors/dinero/auth.js";
import { ResightsError } from "../connectors/resights/client.js";
import {
  createUser,
  enabledPersonalConnectors,
  getUserByEmail,
  hasAccess,
  personalConnectorDisabledMessage,
  updateLastLogin,
  type User,
} from "../db/users.js";
import type { PersonalConnector } from "../db/organizations.js";
import { connectPageUrl, isPendingToken } from "./oauth.js";
import { verifyConnectLink } from "./connect-link.js";

function connectorAllowed(user: User, connector: PersonalConnector): boolean {
  return enabledPersonalConnectors(user).includes(connector);
}

function pendingParam(value: unknown): string | undefined {
  return isPendingToken(value) ? value : undefined;
}

// Startet med ?return=settings (indstillinger) eller ?return=onboarding (velkomstguiden): cookien husker det hen over providerens redirect.
// "claude" sættes af forbindelseslinks fra MCP (connect_service), som ender på en "gå tilbage til Claude"-side.
const RETURN_COOKIE = "connect_return";

// Startet fra MCP-loginets connection-side: tilbage dertil; fra indstillinger: tilbage dertil; ellers til chatten.
function connectDone(req: Request, pending: string | undefined, connector: PersonalConnector, status: string): string {
  if (pending) return connectPageUrl(pending, { [connector]: status });
  if (req.cookies?.[RETURN_COOKIE] === "settings") return `/settings?${connector}=${status}#connections`;
  if (req.cookies?.[RETURN_COOKIE] === "onboarding") return `/onboarding?${connector}=${status}`;
  if (req.cookies?.[RETURN_COOKIE] === "claude") return `/auth/connect-done?${connector}=${status}`;
  return `/chat?${connector}=${status}`;
}

const PROVIDER = "outlook";
const STATE_TTL_MS = 10 * 60 * 1000;
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "public");

// state -> PKCE verifier + den bruger, der startede flowet. In-memory er nok med én instans.
const pendingConnects = new Map<string, { verifier: string; userId: string; pending?: string; createdAt: number }>();
const crypto = new CryptoProvider();

function prunePendingConnects(): void {
  const cutoff = Date.now() - STATE_TTL_MS;
  for (const [state, { createdAt }] of pendingConnects) {
    if (createdAt < cutoff) pendingConnects.delete(state);
  }
}

async function microsoftAuthUrl(userId: string, pending: string | undefined): Promise<string> {
  prunePendingConnects();
  const { verifier, challenge } = await crypto.generatePkceCodes();
  const state = randomBytes(16).toString("hex");
  pendingConnects.set(state, { verifier, userId, pending, createdAt: Date.now() });

  return createMsalClient().getAuthCodeUrl({
    scopes: SCOPES,
    redirectUri: requireEnv("AZURE_REDIRECT_URI"),
    responseMode: "query",
    codeChallenge: challenge,
    codeChallengeMethod: "S256",
    state,
    prompt: "select_account",
  });
}

const economicCookieOptions = {
  httpOnly: true,
  secure: SERVER_URL.startsWith("https://"),
  // lax: cookien sendes med, når e-conomic redirecter brugeren tilbage (top-level GET).
  sameSite: "lax" as const,
  path: "/auth/economic",
};

// Sætter den signerede state-cookie, der binder e-conomics redirect til brugeren, og returnerer install-URL'en.
function startEconomicConnect(res: Response, userId: string, pending: string | undefined): string {
  const state = signEconomicState({ userId, pending, exp: Date.now() + ECONOMIC_STATE_TTL_MS });
  res.cookie(ECONOMIC_STATE_COOKIE, state, { ...economicCookieOptions, maxAge: ECONOMIC_STATE_TTL_MS });
  return getEconomicInstallUrl();
}

export const authRouter = Router();

// Start-routes for personlige connectors. Hver start sætter eller rydder retur-cookien, så et senere flow fra chatten ikke ender i indstillinger.
const CONNECT_START_PATHS = new Set(["/microsoft/connect", "/slack/login", "/google/login", "/github/login", "/economic/login", "/resights/login", "/dinero/login"]);
authRouter.use((req, res, next) => {
  if (req.method === "GET" && CONNECT_START_PATHS.has(req.path)) {
    const options = { httpOnly: true, sameSite: "lax" as const, secure: SERVER_URL.startsWith("https://"), path: "/" };
    if (req.query.return === "settings" || req.query.return === "onboarding") res.cookie(RETURN_COOKIE, req.query.return, { ...options, maxAge: STATE_TTL_MS });
    // Resights-formularen åbnes også fra et forbindelseslink, der lige har sat cookien til "claude".
    else if (!req.query.link) res.clearCookie(RETURN_COOKIE, options);
  }
  next();
});

// --- Login med magic link ---

const sendMagicLinkSchema = z.object({ email: z.email().max(320) });

authRouter.post("/send-magic-link", async (req, res, next) => {
  try {
    const parsed = sendMagicLinkSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ success: false, message: "Skriv en gyldig email." });
      return;
    }

    const user = await getUserByEmail(parsed.data.email);
    if (!hasAccess(user)) {
      res.json({ success: false, message: "Ingen adgang" });
      return;
    }

    setSessionCookie(res, user.email, user.orgId);
    await updateLastLogin(user.email);
    res.json({ success: true, loggedIn: true, redirect: "/chat" });
  } catch (err) {
    next(err);
  }
});

// GET viser kun en "Log ind"-knap; tokenet bruges først ved POST. Ellers ville link-scannere i mail
// (fx Outlook Safe Links) og Slacks link-preview bruge engangslinket, før personen selv klikker.
authRouter.get("/magic", (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.set("Referrer-Policy", "no-referrer");
  res.sendFile(path.join(PUBLIC_DIR, "magic.html"));
});

authRouter.post("/magic", express.urlencoded({ extended: false }), async (req, res, next) => {
  try {
    const token = typeof req.body?.token === "string" ? req.body.token : "";
    const link = token ? await verifyMagicLink(token) : null;
    if (!link) {
      res.redirect("/login?error=invalid");
      return;
    }

    let user = await getUserByEmail(link.email);
    if (!user && link.type === "invite") {
      user = await createUser(link.email, null, "user");
    }
    if (!hasAccess(user)) {
      res.redirect("/login?error=noaccess");
      return;
    }

    setSessionCookie(res, user.email, user.orgId);
    await updateLastLogin(user.email);
    res.redirect("/chat");
  } catch (err) {
    next(err);
  }
});

// Gammel login-URL (bogmærker, gamle links): login sker nu med magic link.
authRouter.get("/login", (_req, res) => {
  res.redirect("/login");
});

authRouter.get("/logout", (_req, res) => {
  clearSessionCookie(res);
  res.redirect("/login");
});

// --- Forbindelseslinks fra MCP (connect_service): starter provider-flowet for brugeren i linket, uden session ---

authRouter.get("/connect-link", async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    res.set("Referrer-Policy", "no-referrer");
    const link = verifyConnectLink(req.query.token);
    if (!link) {
      res.status(400).type("text").send("Linket er udløbet eller ugyldigt. Bed Claude om et nyt forbindelseslink.");
      return;
    }
    const user = await getUserByEmail(link.userId);
    if (!hasAccess(user) || !connectorAllowed(user, link.connector)) {
      res.status(403).type("text").send(personalConnectorDisabledMessage(link.connector));
      return;
    }

    const options = { httpOnly: true, sameSite: "lax" as const, secure: SERVER_URL.startsWith("https://"), path: "/", maxAge: STATE_TTL_MS };
    res.cookie(RETURN_COOKIE, "claude", options);

    switch (link.connector) {
      case "outlook":
        res.redirect(await microsoftAuthUrl(user.email, undefined));
        return;
      case "google":
        res.redirect(getGoogleAuthUrl(user.email, undefined));
        return;
      case "slack":
        res.redirect(getSlackAuthUrl(user.email, SERVER_URL, undefined));
        return;
      case "github":
        res.redirect(getGitHubAuthUrl(user.email, SERVER_URL, undefined));
        return;
      case "economic":
        res.redirect(startEconomicConnect(res, user.email, undefined));
        return;
      case "resights":
        // Ingen OAuth: formularen sender linket med tilbage, så det binder login til brugeren uden session.
        res.redirect(`/auth/resights/login?link=${encodeURIComponent(String(req.query.token))}`);
        return;
      case "dinero":
        res.redirect(`/auth/dinero/login?link=${encodeURIComponent(String(req.query.token))}`);
        return;
    }
  } catch (err) {
    next(err);
  }
});

authRouter.get("/connect-done", (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.sendFile(path.join(PUBLIC_DIR, "connect-done.html"));
});

// --- Connector: Outlook (Microsoft). Kræver session; tokens gemmes på den indloggede bruger ---

authRouter.get("/microsoft/connect", async (req, res, next) => {
  try {
    const user = await getSessionUser(req);
    if (!user) {
      res.redirect("/login");
      return;
    }
    if (!connectorAllowed(user, "outlook")) {
      res.status(403).type("text").send(personalConnectorDisabledMessage("outlook"));
      return;
    }

    res.redirect(await microsoftAuthUrl(user.email, pendingParam(req.query.pending)));
  } catch (err) {
    next(err);
  }
});

// AZURE_REDIRECT_URI peger stadig hertil (/auth/callback), så app-registreringen i Azure er uændret.
authRouter.get("/callback", async (req, res, next) => {
  try {
    const { code, state, error } = req.query as Record<string, string | undefined>;
    const pending = state ? pendingConnects.get(state) : undefined;
    if (state) pendingConnects.delete(state);

    if (error) {
      res.redirect(connectDone(req, pending?.pending, "outlook", error === "access_denied" ? "cancelled" : "error"));
      return;
    }

    if (!code || !pending) {
      res.redirect(connectDone(req, pending?.pending, "outlook", "error"));
      return;
    }
    // Flowet kan være startet fra et forbindelseslink uden session; er der en session, skal den tilhøre samme bruger.
    const sessionUser = await getSessionUser(req);
    if (sessionUser && sessionUser.email !== pending.userId) {
      res.redirect(connectDone(req, pending.pending, "outlook", "error"));
      return;
    }
    // Kan være slået fra (eller brugeren deaktiveret), mens brugeren var hos Microsoft.
    const user = await getUserByEmail(pending.userId);
    if (!hasAccess(user) || !connectorAllowed(user, "outlook")) {
      res.status(403).type("text").send(personalConnectorDisabledMessage("outlook"));
      return;
    }

    const msal = createMsalClient();
    let tokens: ReturnType<typeof toTokenSet>;
    try {
      const result = await msal.acquireTokenByCode({
        code,
        scopes: SCOPES,
        redirectUri: requireEnv("AZURE_REDIRECT_URI"),
        codeVerifier: pending.verifier,
      });
      tokens = toTokenSet(msal, result);
    } catch (err) {
      console.error("Microsoft code exchange fejlede:", err);
      res.redirect(connectDone(req, pending.pending, "outlook", "error"));
      return;
    }

    await upsertTokens(user.email, PROVIDER, tokens.accessToken, tokens.refreshToken, tokens.expiresAt);
    res.redirect(connectDone(req, pending.pending, "outlook", "connected"));
  } catch (err) {
    next(err);
  }
});

// --- Connector: Slack. Kobles på den indloggede bruger ---

authRouter.get("/slack/login", async (req, res, next) => {
  try {
    const user = await getSessionUser(req);
    if (!user) {
      // Browser-route: send til login i stedet for en 401-JSON.
      res.redirect("/login");
      return;
    }
    if (!connectorAllowed(user, "slack")) {
      res.status(403).type("text").send(personalConnectorDisabledMessage("slack"));
      return;
    }
    res.redirect(getSlackAuthUrl(user.email, SERVER_URL, pendingParam(req.query.pending)));
  } catch (err) {
    next(err);
  }
});

authRouter.get("/slack/callback", async (req, res, next) => {
  try {
    const { code, state, error } = req.query as Record<string, string | undefined>;
    const pending = state ? verifySlackState(state) : null;
    if (error) {
      res.redirect(connectDone(req, pending?.pending, "slack", error === "access_denied" ? "cancelled" : "error"));
      return;
    }

    if (!code || !pending) {
      res.status(400).type("text").send("Ugyldig eller udløbet Slack-anmodning. Start forfra på /auth/slack/login.");
      return;
    }

    // Er der en session, skal den tilhøre samme bruger som startede flowet.
    const sessionUser = await getSessionUser(req);
    if (sessionUser && sessionUser.email !== pending.userId) {
      res.status(403).type("text").send("Slack-forbindelsen blev startet af en anden bruger. Start forfra på /auth/slack/login.");
      return;
    }

    // Kan være slået fra (eller brugeren deaktiveret), mens brugeren var hos Slack.
    const owner = await getUserByEmail(pending.userId);
    if (!hasAccess(owner) || !connectorAllowed(owner, "slack")) {
      res.status(403).type("text").send(personalConnectorDisabledMessage("slack"));
      return;
    }

    let slack: Awaited<ReturnType<typeof exchangeSlackCode>>;
    try {
      slack = await exchangeSlackCode(code, `${SERVER_URL}${SLACK_CALLBACK_PATH}`);
    } catch (err) {
      // Fx en udløbet eller genbrugt code: brugeren sendes tilbage til chatten frem for en fejlside.
      console.error("Slack code exchange fejlede:", err);
      res.redirect(connectDone(req, pending.pending, "slack", "error"));
      return;
    }
    await saveSlackToken(pending.userId, slack.teamId, slack.teamName, slack.accessToken);
    res.redirect(connectDone(req, pending.pending, "slack", "connected"));
  } catch (err) {
    next(err);
  }
});

// --- Connector: Google Workspace. Kobles på den indloggede bruger ---

authRouter.get("/google/login", async (req, res, next) => {
  try {
    const user = await getSessionUser(req);
    if (!user) {
      res.redirect("/login");
      return;
    }
    if (!connectorAllowed(user, "google")) {
      res.status(403).type("text").send(personalConnectorDisabledMessage("google"));
      return;
    }
    res.redirect(getGoogleAuthUrl(user.email, pendingParam(req.query.pending)));
  } catch (err) {
    next(err);
  }
});

authRouter.get("/google/callback", async (req, res, next) => {
  try {
    const { code, state, error } = req.query as Record<string, string | undefined>;
    const pending = state ? verifyGoogleState(state) : null;
    if (error) {
      res.redirect(connectDone(req, pending?.pending, "google", error === "access_denied" ? "cancelled" : "error"));
      return;
    }

    if (!code || !pending) {
      res.status(400).type("text").send("Ugyldig eller udløbet Google-anmodning. Start forfra på /auth/google/login.");
      return;
    }

    // Er der en session, skal den tilhøre samme bruger som startede flowet.
    const sessionUser = await getSessionUser(req);
    if (sessionUser && sessionUser.email !== pending.userId) {
      res.status(403).type("text").send("Google-forbindelsen blev startet af en anden bruger. Start forfra på /auth/google/login.");
      return;
    }

    // Kan være slået fra (eller brugeren deaktiveret), mens brugeren var hos Google.
    const owner = await getUserByEmail(pending.userId);
    if (!hasAccess(owner) || !connectorAllowed(owner, "google")) {
      res.status(403).type("text").send(personalConnectorDisabledMessage("google"));
      return;
    }

    let tokens: Awaited<ReturnType<typeof exchangeGoogleCode>>;
    try {
      tokens = await exchangeGoogleCode(code);
    } catch (err) {
      console.error("Google code exchange fejlede:", err);
      res.redirect(connectDone(req, pending.pending, "google", "error"));
      return;
    }
    await saveGoogleTokens(pending.userId, tokens.accessToken, tokens.refreshToken, tokens.expiresAt);
    // Fravalgte tilladelser gør nogle tools ubrugelige; brugeren får besked i stedet for stille fejl senere.
    res.redirect(connectDone(req, pending.pending, "google", tokens.missingScopes.length ? "partial" : "connected"));
  } catch (err) {
    next(err);
  }
});

// --- Connector: GitHub. Kobles på den indloggede bruger ---

authRouter.get("/github/login", async (req, res, next) => {
  try {
    const user = await getSessionUser(req);
    if (!user) {
      res.redirect("/login");
      return;
    }
    if (!connectorAllowed(user, "github")) {
      res.status(403).type("text").send(personalConnectorDisabledMessage("github"));
      return;
    }
    res.redirect(getGitHubAuthUrl(user.email, SERVER_URL, pendingParam(req.query.pending)));
  } catch (err) {
    next(err);
  }
});

authRouter.get("/github/callback", async (req, res, next) => {
  try {
    const { code, state, error } = req.query as Record<string, string | undefined>;
    const pending = state ? verifyGitHubState(state) : null;
    if (error) {
      res.redirect(connectDone(req, pending?.pending, "github", error === "access_denied" ? "cancelled" : "error"));
      return;
    }
    if (!code || !pending) {
      res.status(400).type("text").send("Ugyldig eller udløbet GitHub-anmodning. Start forfra på /auth/github/login.");
      return;
    }

    // Er der en session, skal den tilhøre samme bruger som startede flowet.
    const sessionUser = await getSessionUser(req);
    if (sessionUser && sessionUser.email !== pending.userId) {
      res.status(403).type("text").send("GitHub-forbindelsen blev startet af en anden bruger. Start forfra på /auth/github/login.");
      return;
    }

    // Kan være slået fra (eller brugeren deaktiveret), mens brugeren var hos GitHub.
    const owner = await getUserByEmail(pending.userId);
    if (!hasAccess(owner) || !connectorAllowed(owner, "github")) {
      res.status(403).type("text").send(personalConnectorDisabledMessage("github"));
      return;
    }

    let accessToken: string;
    let username: string;
    try {
      accessToken = await exchangeGitHubCode(code);
      username = await getGitHubUsername(accessToken);
    } catch (err) {
      console.error("GitHub code exchange fejlede:", err);
      res.redirect(connectDone(req, pending.pending, "github", "error"));
      return;
    }
    await saveGitHubToken(pending.userId, accessToken, username);
    res.redirect(connectDone(req, pending.pending, "github", "connected"));
  } catch (err) {
    next(err);
  }
});

// --- Connector: e-conomic. Ingen code exchange: e-conomic sender kundens grant token direkte som ?token= ---

authRouter.get("/economic/login", async (req, res, next) => {
  try {
    const user = await getSessionUser(req);
    if (!user) {
      res.redirect("/login");
      return;
    }
    if (!connectorAllowed(user, "economic")) {
      res.status(403).type("text").send(personalConnectorDisabledMessage("economic"));
      return;
    }
    res.redirect(startEconomicConnect(res, user.email, pendingParam(req.query.pending)));
  } catch (err) {
    next(err);
  }
});

// --- Connector: Resights. Ingen OAuth: brugeren logger ind med sin Resights-konto i vores formular,
// og kun tokens gemmes (aldrig adgangskoden). Brugeren identificeres af sessionen eller et forbindelseslink fra MCP.

const resightsConnectSchema = z.union([
  z.object({ email: z.email().max(320), password: z.string().min(1).max(512) }),
  z.object({ refreshToken: z.string().trim().min(20).max(4096) }),
]);

// Formular-connectors (Resights, Dinero): brugeren er den indloggede, eller den i et forbindelseslink fra MCP.
async function formConnectUser(req: Request, connector: "resights" | "dinero"): Promise<User | null> {
  const link = typeof req.query.link === "string" ? verifyConnectLink(req.query.link) : null;
  const sessionUser = await getSessionUser(req);
  if (link) {
    if (link.connector !== connector) return null;
    // Er der en session, skal den tilhøre samme bruger som linket.
    if (sessionUser && sessionUser.email !== link.userId) return null;
    return getUserByEmail(link.userId);
  }
  return sessionUser;
}

authRouter.get("/resights/login", async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    res.set("Referrer-Policy", "no-referrer");
    const user = await formConnectUser(req, "resights");
    if (!user) {
      if (req.query.link) res.status(400).type("text").send("Linket er udløbet eller ugyldigt. Bed Claude om et nyt forbindelseslink.");
      else res.redirect("/login");
      return;
    }
    if (!hasAccess(user) || !connectorAllowed(user, "resights")) {
      res.status(403).type("text").send(personalConnectorDisabledMessage("resights"));
      return;
    }
    res.sendFile(path.join(PUBLIC_DIR, "resights-connect.html"));
  } catch (err) {
    next(err);
  }
});

authRouter.post("/resights/login", async (req, res, next) => {
  try {
    const user = await formConnectUser(req, "resights");
    if (!user) {
      res.status(401).json({ error: "Linket er udløbet, eller du er ikke logget ind. Start forbindelsen forfra." });
      return;
    }
    if (!hasAccess(user) || !connectorAllowed(user, "resights")) {
      res.status(403).json({ error: personalConnectorDisabledMessage("resights") });
      return;
    }
    const parsed = resightsConnectSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Udfyld email og adgangskode (eller indsæt et refresh token)." });
      return;
    }

    try {
      const tokens = "refreshToken" in parsed.data
        ? await tokensFromRefreshToken(parsed.data.refreshToken)
        : await loginResights(parsed.data.email, parsed.data.password);
      await saveResightsConnection(user.email, tokens);
    } catch (err) {
      if (err instanceof ResightsError) {
        console.warn(`Resights-forbindelse fejlede for ${user.email}: ${err.message}`);
        res.status(400).json({ error: err.message });
        return;
      }
      throw err;
    }
    res.json({ redirect: connectDone(req, pendingParam(req.query.pending), "resights", "connected") });
  } catch (err) {
    next(err);
  }
});

// --- Connector: Dinero. Ingen OAuth for os: brugeren indsætter en API-nøgle fra sin Dinero-organisation,
// som testes og gemmes krypteret. Brugeren identificeres af sessionen eller et forbindelseslink fra MCP.

const dineroConnectSchema = z.object({ apiKey: z.string().trim().min(10).max(512) });

authRouter.get("/dinero/login", async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    res.set("Referrer-Policy", "no-referrer");
    const user = await formConnectUser(req, "dinero");
    if (!user) {
      if (req.query.link) res.status(400).type("text").send("Linket er udløbet eller ugyldigt. Bed Claude om et nyt forbindelseslink.");
      else res.redirect("/login");
      return;
    }
    if (!hasAccess(user) || !connectorAllowed(user, "dinero")) {
      res.status(403).type("text").send(personalConnectorDisabledMessage("dinero"));
      return;
    }
    res.sendFile(path.join(PUBLIC_DIR, "dinero-connect.html"));
  } catch (err) {
    next(err);
  }
});

authRouter.post("/dinero/login", async (req, res, next) => {
  try {
    const user = await formConnectUser(req, "dinero");
    if (!user) {
      res.status(401).json({ error: "Linket er udløbet, eller du er ikke logget ind. Start forbindelsen forfra." });
      return;
    }
    if (!hasAccess(user) || !connectorAllowed(user, "dinero")) {
      res.status(403).json({ error: personalConnectorDisabledMessage("dinero") });
      return;
    }
    const parsed = dineroConnectSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Indsæt API-nøglen fra Dinero." });
      return;
    }
    const result = await saveDineroConnection(user.email, parsed.data.apiKey);
    if (!result.success) {
      res.status(400).json({ error: result.message });
      return;
    }
    res.json({ redirect: connectDone(req, pendingParam(req.query.pending), "dinero", "connected") });
  } catch (err) {
    next(err);
  }
});

authRouter.get("/economic/callback", async (req, res, next) => {
  try {
    const pending = verifyEconomicState(req.cookies?.[ECONOMIC_STATE_COOKIE]);
    res.clearCookie(ECONOMIC_STATE_COOKIE, economicCookieOptions);

    // Kun et flow, som er startet her (state-cookien), må gemme et token (se EconomicState).
    if (!pending) {
      res.redirect(connectDone(req, undefined, "economic", "expired"));
      return;
    }
    // Flowet kan være startet fra et forbindelseslink uden session; er der en session, skal den tilhøre samme bruger.
    const sessionUser = await getSessionUser(req);
    if (sessionUser && sessionUser.email !== pending.userId) {
      res.redirect(connectDone(req, pending.pending, "economic", "expired"));
      return;
    }
    const user = await getUserByEmail(pending.userId);

    const token = req.query.token;
    if (typeof token !== "string" || !token.trim() || token.length > 512) {
      // Uden token har brugeren typisk afvist adgangen i e-conomic.
      res.redirect(connectDone(req, pending.pending, "economic", "cancelled"));
      return;
    }
    // Kan være slået fra (eller brugeren deaktiveret), mens brugeren var hos e-conomic.
    if (!hasAccess(user) || !connectorAllowed(user, "economic")) {
      res.status(403).type("text").send(personalConnectorDisabledMessage("economic"));
      return;
    }

    const result = await saveEconomicGrant(user.email, token.trim());
    if (!result.success) {
      console.error("e-conomic grant token kunne ikke verificeres:", result.message);
      res.redirect(connectDone(req, pending.pending, "economic", "error"));
      return;
    }
    res.redirect(connectDone(req, pending.pending, "economic", "connected"));
  } catch (err) {
    next(err);
  }
});

import { randomBytes } from "node:crypto";
import { Router } from "express";
import { CryptoProvider } from "@azure/msal-node";
import { createMsalClient, SCOPES, toTokenSet } from "./graph.js";
import { upsertTokens } from "./supabase.js";
import { isEmailAllowed, requireEnv, SERVER_URL } from "./env.js";
import { clearSessionCookie, getSessionUserId, setSessionCookie } from "./session.js";
import { exchangeSlackCode, getSlackAuthUrl, saveSlackToken, SLACK_CALLBACK_PATH, verifySlackState } from "./slack.js";

const PROVIDER = "outlook";
const STATE_TTL_MS = 10 * 60 * 1000;

// state -> PKCE verifier. In-memory er nok med én instans og én bruger.
const pendingLogins = new Map<string, { verifier: string; createdAt: number }>();
const crypto = new CryptoProvider();

function prunePendingLogins(): void {
  const cutoff = Date.now() - STATE_TTL_MS;
  for (const [state, { createdAt }] of pendingLogins) {
    if (createdAt < cutoff) pendingLogins.delete(state);
  }
}

export const authRouter = Router();

authRouter.get("/login", async (_req, res, next) => {
  try {
    prunePendingLogins();
    const { verifier, challenge } = await crypto.generatePkceCodes();
    const state = randomBytes(16).toString("hex");
    pendingLogins.set(state, { verifier, createdAt: Date.now() });

    const url = await createMsalClient().getAuthCodeUrl({
      scopes: SCOPES,
      redirectUri: requireEnv("AZURE_REDIRECT_URI"),
      responseMode: "query",
      codeChallenge: challenge,
      codeChallengeMethod: "S256",
      state,
    });
    res.redirect(url);
  } catch (err) {
    next(err);
  }
});

authRouter.get("/callback", async (req, res, next) => {
  try {
    const { code, state, error, error_description } = req.query as Record<string, string | undefined>;

    if (error) {
      res.status(400).type("text").send(`Login fejlede: ${error_description ?? error}`);
      return;
    }

    const pending = state ? pendingLogins.get(state) : undefined;
    if (!code || !state || !pending) {
      res.status(400).type("text").send("Ugyldig eller udløbet login-anmodning. Start forfra på /auth/login.");
      return;
    }
    pendingLogins.delete(state);

    const msal = createMsalClient();
    const result = await msal.acquireTokenByCode({
      code,
      scopes: SCOPES,
      redirectUri: requireEnv("AZURE_REDIRECT_URI"),
      codeVerifier: pending.verifier,
    });
    const tokens = toTokenSet(msal, result);

    // Samme bruger-id (email) og whitelist som OAuth-flowet i oauth.ts.
    const claims = result?.idTokenClaims as { email?: string } | undefined;
    const userId = (claims?.email ?? result?.account?.username)?.toLowerCase();
    if (!userId) throw new Error("Kunne ikke finde brugerens email i Microsoft-svaret");

    if (!isEmailAllowed(userId)) {
      console.warn(`Afvist login fra: ${userId}`);
      res.status(403).type("text").send("Din konto har ikke adgang.");
      return;
    }

    await upsertTokens(userId, PROVIDER, tokens.accessToken, tokens.refreshToken, tokens.expiresAt);

    setSessionCookie(res, userId);
    res.redirect("/chat");
  } catch (err) {
    next(err);
  }
});

// --- Slack: kobles på den bruger, der allerede er logget ind med Microsoft ---

authRouter.get("/slack/login", (req, res, next) => {
  try {
    const userId = getSessionUserId(req);
    if (!userId) {
      // Browser-route: send til login i stedet for en 401-JSON.
      res.redirect("/auth/login");
      return;
    }
    res.redirect(getSlackAuthUrl(userId, SERVER_URL));
  } catch (err) {
    next(err);
  }
});

authRouter.get("/slack/callback", async (req, res, next) => {
  try {
    const { code, state, error } = req.query as Record<string, string | undefined>;
    if (error) {
      res.redirect(`/chat?slack=${error === "access_denied" ? "cancelled" : "error"}`);
      return;
    }

    const pending = state ? verifySlackState(state) : null;
    if (!code || !pending) {
      res.status(400).type("text").send("Ugyldig eller udløbet Slack-anmodning. Start forfra på /auth/slack/login.");
      return;
    }

    // Er der en session, skal den tilhøre samme bruger som startede flowet.
    const sessionUserId = getSessionUserId(req);
    if (sessionUserId && sessionUserId !== pending.userId) {
      res.status(403).type("text").send("Slack-forbindelsen blev startet af en anden bruger. Start forfra på /auth/slack/login.");
      return;
    }

    let slack: Awaited<ReturnType<typeof exchangeSlackCode>>;
    try {
      slack = await exchangeSlackCode(code, `${SERVER_URL}${SLACK_CALLBACK_PATH}`);
    } catch (err) {
      // Fx en udløbet eller genbrugt code: brugeren sendes tilbage til chatten frem for en fejlside.
      console.error("Slack code exchange fejlede:", err);
      res.redirect("/chat?slack=error");
      return;
    }
    await saveSlackToken(pending.userId, slack.teamId, slack.teamName, slack.accessToken);
    res.redirect("/chat?slack=connected");
  } catch (err) {
    next(err);
  }
});

authRouter.get("/logout", (_req, res) => {
  clearSessionCookie(res);
  res.redirect("/");
});

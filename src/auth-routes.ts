import { randomBytes } from "node:crypto";
import { Router } from "express";
import { CryptoProvider } from "@azure/msal-node";
import { createMsalClient, SCOPES, toTokenSet } from "./graph.js";
import { upsertTokens } from "./supabase.js";
import { isEmailAllowed, requireEnv } from "./env.js";
import { clearSessionCookie, setSessionCookie } from "./session.js";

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

authRouter.get("/logout", (_req, res) => {
  clearSessionCookie(res);
  res.redirect("/");
});

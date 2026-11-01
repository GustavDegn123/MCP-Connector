import { createHmac, timingSafeEqual } from "node:crypto";
import type { CookieOptions, Request, RequestHandler, Response } from "express";
import { requireEnv, SERVER_URL } from "../lib/env.js";
import { getUserByEmail, hasAccess, OrgAccessError, resolveOrg, type User } from "../db/users.js";
import { logWarning } from "../lib/log.js";

const COOKIE_NAME = "session";
// "Husk mig": brugeren logges kun ud efter 30 dage uden besøg (eller ved aktivt logout).
// Cookien fornyes ved aktivitet, højst én gang i timen; levetiden er 30 dage plus det interval,
// så en bruger, der var aktiv lige før en fornyelse, stadig har fulde 30 dage fra sit sidste besøg.
const SESSION_IDLE_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_REFRESH_AFTER_MS = 60 * 60 * 1000;
const SESSION_TTL_MS = SESSION_IDLE_MS + SESSION_REFRESH_AFTER_MS;

interface SessionPayload {
  userId: string;
  org_id: string | null;
  issuedAt: number;
}

function sign(payload: string): string {
  return createHmac("sha256", requireEnv("SESSION_SECRET")).update(payload).digest("base64url");
}

function cookieOptions(): CookieOptions {
  return {
    httpOnly: true,
    // Lokalt kører vi over http, så secure-flaget ville blokere cookien.
    secure: SERVER_URL.startsWith("https://"),
    sameSite: "lax",
    path: "/",
  };
}

export function createSessionToken(userId: string, orgId: string | null = null): string {
  const payload: SessionPayload = { userId, org_id: orgId, issuedAt: Date.now() };
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${encoded}.${sign(encoded)}`;
}

export function verifySessionToken(token: string): string | null {
  return readSessionToken(token)?.userId ?? null;
}

function readSessionToken(token: string): SessionPayload | null {
  const [encoded, signature] = token.split(".");
  if (!encoded || !signature) return null;

  const expected = Buffer.from(sign(encoded));
  const actual = Buffer.from(signature);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;

  try {
    const payload = JSON.parse(Buffer.from(encoded, "base64url").toString()) as SessionPayload;
    if (typeof payload.userId !== "string" || typeof payload.issuedAt !== "number") return null;
    if (Date.now() - payload.issuedAt > SESSION_TTL_MS) return null;
    return payload;
  } catch (err) {
    // Signaturen passede, men indholdet kunne ikke læses; sessionen afvises. Cookien logges ikke.
    logWarning("Session-cookie med gyldig signatur kunne ikke læses", err);
    return null;
  }
}

export function setSessionCookie(res: Response, userId: string, orgId: string | null = null): void {
  res.cookie(COOKIE_NAME, createSessionToken(userId, orgId), { ...cookieOptions(), maxAge: SESSION_TTL_MS });
}

// Glidende udløb: enhver request med en gyldig session over en time gammel (sider, API-kald, streaming) får en ny cookie.
// Kun signaturen tjekkes her; adgangen tjekkes stadig mod users-tabellen ved hver beskyttet request.
// Logout springes over, så cookien ikke fornyes i samme svar, som sletter den.
export const refreshSession: RequestHandler = (req, res, next) => {
  if (req.path === "/auth/logout") return next();
  const token: unknown = req.cookies?.[COOKIE_NAME];
  const payload = typeof token === "string" ? readSessionToken(token) : null;
  if (payload && Date.now() - payload.issuedAt > SESSION_REFRESH_AFTER_MS) setSessionCookie(res, payload.userId, payload.org_id);
  next();
};

export async function getSessionUserId(req: Request): Promise<string | null> {
  return (await getSessionUser(req))?.email ?? null;
}

export async function getSessionOrgId(req: Request): Promise<string | null> {
  return (await getSessionUser(req))?.orgId ?? null;
}

export function clearSessionCookie(res: Response): void {
  res.clearCookie(COOKIE_NAME, cookieOptions());
}

// Slår brugeren op i users-tabellen ved hver request, så en deaktiveret bruger mister adgang med det samme.
export async function getSessionUser(req: Request): Promise<User | null> {
  const token: unknown = req.cookies?.[COOKIE_NAME];
  if (typeof token !== "string") return null;

  const email = verifySessionToken(token);
  if (!email) return null;

  const user = await getUserByEmail(email);
  return hasAccess(user) ? user : null;
}

// res.locals.userId er brugerens email – det id, som token-tabellerne og tools bruger.
function sessionMiddleware(check: (user: User) => boolean, status: number, error: string): RequestHandler {
  return async (req, res, next) => {
    try {
      const user = await getSessionUser(req);
      if (!user) {
        res.status(401).json({ error: "Ikke logget ind" });
        return;
      }
      if (!check(user)) {
        res.status(status).json({ error });
        return;
      }
      res.locals.user = user;
      res.locals.userId = user.email;
      next();
    } catch (err) {
      next(err);
    }
  };
}

export const requireSession = sessionMiddleware(() => true, 401, "Ikke logget ind");
export const requireAdmin = sessionMiddleware((user) => user.role === "org_admin" || user.role === "platform_admin", 403, "Kræver administrator-adgang");
export const requirePlatformAdmin = sessionMiddleware((user) => user.role === "platform_admin", 403, "Kræver platformadministrator-adgang");

// Som requireSession, men kræver også en organisation (resolveOrg); res.locals.orgId sættes. Uden organisation: 403.
export function requireOrg(what: string): RequestHandler {
  return (req, res, next) =>
    requireSession(req, res, async (err?: unknown) => {
      if (err) return next(err);
      try {
        res.locals.orgId = (await resolveOrg(res.locals.user as User, what)).orgId;
        next();
      } catch (orgErr) {
        if (orgErr instanceof OrgAccessError) return void res.status(403).json({ error: orgErr.message });
        next(orgErr);
      }
    });
}

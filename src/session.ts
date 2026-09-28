import { createHmac, timingSafeEqual } from "node:crypto";
import type { CookieOptions, Request, RequestHandler, Response } from "express";
import { requireEnv, SERVER_URL } from "./env.js";
import { getUserByEmail, type User } from "./users.js";

const COOKIE_NAME = "session";
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;

interface SessionPayload {
  userId: string;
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

export function createSessionToken(userId: string): string {
  const payload: SessionPayload = { userId, issuedAt: Date.now() };
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${encoded}.${sign(encoded)}`;
}

export function verifySessionToken(token: string): string | null {
  const [encoded, signature] = token.split(".");
  if (!encoded || !signature) return null;

  const expected = Buffer.from(sign(encoded));
  const actual = Buffer.from(signature);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;

  try {
    const payload = JSON.parse(Buffer.from(encoded, "base64url").toString()) as SessionPayload;
    if (typeof payload.userId !== "string" || typeof payload.issuedAt !== "number") return null;
    if (Date.now() - payload.issuedAt > SESSION_TTL_MS) return null;
    return payload.userId;
  } catch {
    return null;
  }
}

export function setSessionCookie(res: Response, userId: string): void {
  res.cookie(COOKIE_NAME, createSessionToken(userId), { ...cookieOptions(), maxAge: SESSION_TTL_MS });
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
  return user?.active ? user : null;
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
export const requireAdmin = sessionMiddleware((user) => user.role === "admin", 403, "Kræver administrator-adgang");

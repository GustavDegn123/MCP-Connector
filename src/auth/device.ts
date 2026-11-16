import { randomUUID } from "node:crypto";
import type { CookieOptions, Request, RequestHandler, Response } from "express";
import { SERVER_URL } from "../lib/env.js";
import { logWarning } from "../lib/log.js";
import { supabase } from "../db/supabase.js";
import { getUserById, hasAccess, updateLastLogin, type User } from "../db/users.js";
import { hashToken } from "./magic-link.js";
import { setSessionCookie } from "./session.js";

// Registrerede enheder (public.device_tokens, supabase/031_login_tokens.sql): efter et magic link-login får browseren en
// langlivet device_token-cookie, så brugeren ikke skal logge ind igen på enheden. Kun hashen af tokenet gemmes.
// Logout sletter enheden; en deaktiveret bruger logges ikke ind (hasAccess tjekkes ved hver genkendelse).

export const DEVICE_COOKIE = "device_token";
// 10 år. Browsere kan selv sætte et loft (Chrome: 400 dage); cookien fornyes, hver gang enheden genkendes.
const DEVICE_TTL_MS = 10 * 365 * 24 * 60 * 60 * 1000;

function cookieOptions(): CookieOptions {
  return { httpOnly: true, secure: SERVER_URL.startsWith("https://"), sameSite: "lax", path: "/" };
}

function setDeviceCookie(res: Response, token: string): void {
  res.cookie(DEVICE_COOKIE, token, { ...cookieOptions(), maxAge: DEVICE_TTL_MS });
}

function deviceCookie(req: Request): string | null {
  const token: unknown = req.cookies?.[DEVICE_COOKIE];
  return typeof token === "string" && token.length > 0 && token.length <= 100 ? token : null;
}

export async function registerDevice(res: Response, userId: string): Promise<void> {
  const token = randomUUID();
  const { error } = await supabase().from("device_tokens").insert({ token_hash: hashToken(token), user_id: userId });
  if (error) throw new Error(`Kunne ikke registrere enheden: ${error.message}`);
  setDeviceCookie(res, token);
}

// Brugeren bag en registreret enhed; last_used_at opdateres. null for ukendte enheder.
export async function userForDevice(token: string): Promise<User | null> {
  const { data, error } = await supabase()
    .from("device_tokens")
    .update({ last_used_at: new Date().toISOString() })
    .eq("token_hash", hashToken(token))
    .select("user_id");
  if (error) throw new Error(`Kunne ikke slå enheden op: ${error.message}`);
  const userId = data?.[0]?.user_id;
  return typeof userId === "string" ? getUserById(userId) : null;
}

// Ved logout: enheden slettes, så den ikke logger brugeren ind igen. Fejler sletningen, ryddes cookien stadig.
export async function forgetDevice(req: Request, res: Response): Promise<void> {
  const token = deviceCookie(req);
  res.clearCookie(DEVICE_COOKIE, cookieOptions());
  if (!token) return;
  const { error } = await supabase().from("device_tokens").delete().eq("token_hash", hashToken(token));
  if (error) logWarning("Kunne ikke slette enheden ved logout", error.message);
}

// Efter et verificeret login: session plus registreret enhed.
export async function completeLogin(res: Response, user: User): Promise<void> {
  setSessionCookie(res, user.email, user.orgId);
  await updateLastLogin(user.email);
  await registerDevice(res, user.id);
  console.log(`${new Date().toISOString()} [Device] ${res.req.hostname}: ny enhed registreret for ${user.email}`);
}

// Før login-siden vises: en kendt enhed for en bruger med adgang får en session og sendes til appen.
// Ukendte eller tilbagekaldte enheder får cookien ryddet; opslagsfejl viser bare login-siden.
// Hver gren logges med host (cookies er host-specifikke), aldrig med selve tokenet.
export const deviceLogin: RequestHandler = async (req, res, next) => {
  const log = (message: string) => console.log(`${new Date().toISOString()} [Device] ${req.hostname}: ${message}`);
  const token = deviceCookie(req);
  if (!token) {
    log("ingen device_token-cookie, viser login");
    return next();
  }
  try {
    const user = await userForDevice(token);
    if (!user) {
      log("ukendt eller slettet enhed, rydder cookien");
      res.clearCookie(DEVICE_COOKIE, cookieOptions());
      return next();
    }
    const email = user.email;
    if (!hasAccess(user)) {
      log(`${email} har ikke adgang, rydder cookien`);
      res.clearCookie(DEVICE_COOKIE, cookieOptions());
      return next();
    }
    setSessionCookie(res, user.email, user.orgId);
    setDeviceCookie(res, token);
    await updateLastLogin(user.email);
    log(`enhed genkendt for ${user.email}, logger ind`);
    res.redirect("/chat");
  } catch (err) {
    logWarning(`${new Date().toISOString()} [Device] ${req.hostname}: opslag fejlede, viser login`, err);
    next();
  }
};

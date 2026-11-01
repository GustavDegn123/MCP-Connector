import { createHmac, timingSafeEqual } from "node:crypto";
import { requireEnv, SERVER_URL } from "../lib/env.js";
import { isPersonalConnector, type PersonalConnector } from "../db/organizations.js";
import { logWarning } from "../lib/log.js";

// Forbindelseslinks til brugere uden session i browseren (fx fra Claude.ai/Desktop via MCP).
// Linket må kun starte provider-flowet for netop den bruger og connector; det logger ikke ind i appen.
const CONNECT_LINK_TTL_MS = 15 * 60 * 1000;
export const CONNECT_LINK_PATH = "/auth/connect-link";

export interface ConnectLink {
  userId: string;
  connector: PersonalConnector;
  exp: number;
}

function linkKey(): Buffer {
  return createHmac("sha256", requireEnv("SESSION_SECRET")).update("connect-link").digest();
}

function signPayload(payload: string): string {
  return createHmac("sha256", linkKey()).update(payload).digest("base64url");
}

export function createConnectLink(userId: string, connector: PersonalConnector): string {
  const data: ConnectLink = { userId, connector, exp: Date.now() + CONNECT_LINK_TTL_MS };
  const payload = Buffer.from(JSON.stringify(data)).toString("base64url");
  const url = new URL(CONNECT_LINK_PATH, SERVER_URL);
  url.searchParams.set("token", `${payload}.${signPayload(payload)}`);
  return url.href;
}

export function verifyConnectLink(value: unknown): ConnectLink | null {
  if (typeof value !== "string") return null;
  const [payload, signature] = value.split(".");
  if (!payload || !signature) return null;

  const expected = Buffer.from(signPayload(payload));
  const actual = Buffer.from(signature);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;

  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString()) as ConnectLink;
    if (typeof data.userId !== "string" || !isPersonalConnector(data.connector) || !(data.exp > Date.now())) return null;
    return data;
  } catch (err) {
    // Signaturen passede, men indholdet kunne ikke læses; tokenet afvises. Indholdet logges ikke.
    logWarning("Forbindelseslink med gyldig signatur kunne ikke læses", err);
    return null;
  }
}

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { requireEnv } from "./env.js";

// secret kan angives eksplicit (fx af scripts/re-encrypt-config.ts ved nøgleskift); ellers bruges SQL_ENCRYPTION_KEY.
function encryptionKey(secret = requireEnv("SQL_ENCRYPTION_KEY")): Buffer {
  return createHash("sha256").update(secret).digest();
}

export function encryptSecret(plain: string, secret?: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(secret), iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return ["v1", iv, cipher.getAuthTag(), data].map((part) => (typeof part === "string" ? part : part.toString("base64url"))).join(":");
}

export function decryptSecret(stored: string, secret?: string): string {
  const [version, iv, tag, data] = stored.split(":");
  if (version !== "v1" || !iv || !tag || !data) throw new Error("Gemt password har ukendt format");
  const decipher = createDecipheriv("aes-256-gcm", encryptionKey(secret), Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]).toString("utf8");
}

// --- Tokens, der kun skal sammenlignes (MCP-tokens): gemmes som SHA-256-hash, aldrig i klartekst ---

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function isSha256Hex(value: string): boolean {
  return /^[0-9a-f]{64}$/.test(value);
}

// --- OAuth-tokens (Microsoft, Google, Slack) ---
// Tokens fra før krypteringen ligger i klartekst. De genkendes på formatet (ingen af udbydernes tokens begynder med "v1:"),
// bruges som de er og krypteres ved næste skrivning (se db/supabase.ts og connectors/google/auth.ts).
// En værdi i krypteret format, der ikke kan dekrypteres (forkert nøgle), giver en fejl i stedet for at blive sendt videre som token.

export function isEncryptedSecret(stored: string): boolean {
  const parts = stored.split(":");
  return parts.length === 4 && parts[0] === "v1" && parts.slice(1).every((part) => /^[\w-]+$/.test(part));
}

export interface StoredToken {
  value: string;
  // true: værdien lå i klartekst og bør krypteres.
  plaintext: boolean;
}

export function readStoredToken(stored: string): StoredToken {
  if (!isEncryptedSecret(stored)) return { value: stored, plaintext: true };
  return { value: decryptSecret(stored), plaintext: false };
}

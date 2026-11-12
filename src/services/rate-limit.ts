import { createHash } from "node:crypto";
import { takeRateLimitSlot } from "../db/locks.js";
import { logWarning } from "../lib/log.js";

// Rate limits mod eksterne API'er (e-conomic, Dinero), delt mellem alle maskiner i databasen (rate_limit_calls,
// supabase/028_distributed_locks.sql).

// Nøglen bygges af en hash, så API-nøgler og tokens aldrig gemmes i klartekst.
export function rateLimitKey(system: string, secret: string): string {
  return `${system}:${createHash("sha256").update(secret).digest("hex")}`;
}

// Fejler databasen, sendes kaldet alligevel (systemets 429-svar er sikkerhedsnettet); advarslen logges højst hvert minut.
let lastWarning = 0;

// Venter, til der er en ledig plads: højst limit kald pr. windowMs for nøglen.
export async function waitForRateLimitSlot(key: string, limit: number, windowMs: number): Promise<void> {
  for (;;) {
    let waitMs: number;
    try {
      waitMs = await takeRateLimitSlot(key, limit, windowMs);
    } catch (err) {
      if (Date.now() - lastWarning > 60_000) {
        lastWarning = Date.now();
        logWarning(`Rate limit for ${key.split(":")[0]} kunne ikke tjekkes i databasen; kaldet sendes uden`, err);
      }
      return;
    }
    if (waitMs === 0) return;
    // Lidt spredning, så ventende kald fra flere maskiner ikke rammer databasen på samme millisekund.
    await new Promise((resolve) => setTimeout(resolve, waitMs + Math.floor(Math.random() * 50)));
  }
}

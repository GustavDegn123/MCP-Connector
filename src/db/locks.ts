import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { logWarning } from "../lib/log.js";
import { supabase } from "./supabase.js";

// Locks og rate limits på tværs af Fly-maskiner (supabase/028_distributed_locks.sql). Al logik ligger i SQL-funktionerne,
// så hvert kald er ét atomisk RPC-kald.

// En lock udløber af sig selv efter TTL, hvis maskinen dør; mens jobbet kører, fornyes den hvert tredje af TTL'en.
export const LOCK_TTL_MS = 5 * 60 * 1000;

// Unik pr. acquire: maskine, proces og et tilfældigt id, så to kald i samme proces heller ikke deler en lock.
function newHolder(): string {
  return `${process.env.FLY_MACHINE_ID || hostname()}:${process.pid}:${randomUUID()}`;
}

export interface HeldLock {
  key: string;
  holder: string;
  // true: fornyelsen fejlede, og locken kan være overtaget af en anden. Jobbet kører færdigt, men det logges.
  readonly lost: boolean;
  release(): Promise<void>;
}

async function rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase().rpc(fn, args);
  if (error) throw new Error(`${fn} fejlede: ${error.message}`);
  return data as T;
}

// null, hvis en anden holder locken. Kaster, hvis databasen ikke svarer: så køres jobbet ikke (hellere sprunget over end dobbelt).
export async function acquireLock(key: string, options: { scope?: string; ttlMs?: number } = {}): Promise<HeldLock | null> {
  const ttlMs = options.ttlMs ?? LOCK_TTL_MS;
  const ttlSeconds = Math.ceil(ttlMs / 1000);
  const holder = newHolder();
  const acquired = await rpc<boolean | null>("try_acquire_lock", { p_key: key, p_holder: holder, p_ttl_seconds: ttlSeconds, p_scope: options.scope ?? null });
  if (acquired !== true) return null;

  let lost = false;
  let renewing: Promise<void> = Promise.resolve();
  const timer = setInterval(() => {
    renewing = rpc<boolean>("renew_lock", { p_key: key, p_holder: holder, p_ttl_seconds: ttlSeconds }).then(
      (renewed) => {
        if (renewed) return;
        lost = true;
        clearInterval(timer);
        logWarning(`[Lock] ${key}`, new Error("Locken udløb, før den kunne fornyes; en anden maskine kan have overtaget den"));
      },
      // Én fejlet fornyelse er ikke tabet: locken gælder stadig resten af TTL'en, og næste fornyelse prøver igen.
      (err: unknown) => logWarning(`[Lock] ${key} kunne ikke fornyes`, err),
    );
  }, Math.max(1000, Math.floor(ttlMs / 3)));
  timer.unref();

  return {
    key,
    holder,
    get lost() {
      return lost;
    },
    async release() {
      clearInterval(timer);
      await renewing;
      // Fejler frigivelsen, udløber locken af sig selv efter TTL'en.
      await rpc("release_lock", { p_key: key, p_holder: holder }).catch((err: unknown) => logWarning(`[Lock] ${key} kunne ikke frigives`, err));
    },
  };
}

export interface ActiveLock {
  key: string;
  scope: string | null;
}

// Holdte locks, hvis nøgle begynder med prefix.
export async function activeLocks(prefix: string): Promise<ActiveLock[]> {
  return (await rpc<ActiveLock[] | null>("active_locks", { p_prefix: prefix })) ?? [];
}

// Kører fn under locken; null, hvis en anden holder den.
export async function withLock<T>(key: string, fn: () => Promise<T>, options: { scope?: string; ttlMs?: number } = {}): Promise<T | null> {
  const lock = await acquireLock(key, options);
  if (!lock) return null;
  try {
    return await fn();
  } finally {
    await lock.release();
  }
}

// --- Rate limits (glidende vindue, delt mellem maskiner) ---

// 0, hvis kaldet må sendes nu, ellers antal millisekunder til næste ledige plads.
export async function takeRateLimitSlot(key: string, limit: number, windowMs: number): Promise<number> {
  const wait = await rpc<number>("take_rate_limit_slot", { p_key: key, p_limit: limit, p_window_ms: windowMs });
  return Math.max(0, Number(wait) || 0);
}

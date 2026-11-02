import { createHash, timingSafeEqual } from "node:crypto";
import { Router, type Request } from "express";
import { requireSession } from "../auth/session.js";
import { getLatestSyncJobs } from "../db/sync.js";
import type { User } from "../db/users.js";
import { syncAllOrganizations } from "../jobs/sync-all.js";

export const syncRouter = Router();

// Seneste automatiske sync pr. connector og entity for den indloggede brugers egen organisation.
syncRouter.get("/api/sync/status", requireSession, async (_req, res, next) => {
  try {
    const orgId = (res.locals.user as User).orgId;
    res.set("Cache-Control", "private, no-store");
    if (!orgId) return void res.json([]);
    const jobs = await getLatestSyncJobs(orgId);
    res.json(
      jobs.map((job) => ({
        connector: job.connector,
        entity: job.entity,
        status: job.status,
        records_synced: job.recordsSynced,
        completed_at: job.completedAt,
        error: job.error,
      })),
    );
  } catch (err) {
    next(err);
  }
});

// Nøglen sammenlignes som hash, så sammenligningen tager samme tid uanset længde og indhold.
// Uden SYNC_SECRET kan intet kald godkendes.
export function validSyncKey(req: Request): boolean {
  const secret = process.env.SYNC_SECRET;
  const key = req.get("X-Sync-Key");
  if (!secret || !key) return false;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(key), digest(secret));
}

// Primær trigger for den automatiske sync (fx et cron-job uden for appen); scheduleren i jobs/scheduler.ts er fallback.
// Kører alle organisationer med Dinero eller e-conomic, én ad gangen, og svarer først, når de er færdige.
// 409, hvis en sync allerede kører (startet af scheduleren eller et tidligere kald).
syncRouter.post("/api/sync/trigger", async (req, res, next) => {
  if (!validSyncKey(req)) {
    if (!process.env.SYNC_SECRET) console.warn(`${new Date().toISOString()} [Sync] POST /api/sync/trigger afvist: SYNC_SECRET er ikke sat`);
    return void res.status(401).json({ ok: false, error: "Ugyldig eller manglende X-Sync-Key." });
  }
  try {
    const results = await syncAllOrganizations("api");
    if (!results) return void res.status(409).json({ ok: false, error: "En sync kører allerede. Prøv igen, når den er færdig." });
    res.json({
      ok: true,
      orgs: results.length,
      results: results.map((r) => ({
        orgId: r.orgId,
        orgName: r.orgName,
        dinero: r.dinero && { account: r.dinero.account, synced: r.dinero.synced, failed: r.dinero.failed, warnings: r.dinero.warnings },
        economic: r.economic && { account: r.economic.account, synced: r.economic.synced, failed: r.economic.failed, warnings: r.economic.warnings },
        autoLinked: r.autoLinked,
        warnings: r.warnings,
      })),
    });
  } catch (err) {
    next(err);
  }
});

import { Router } from "express";
import { requireSession } from "../auth/session.js";
import { getLatestSyncJobs } from "../db/sync.js";
import type { User } from "../db/users.js";

// Seneste automatiske sync pr. connector og entity for den indloggede brugers egen organisation.
export const syncRouter = Router();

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

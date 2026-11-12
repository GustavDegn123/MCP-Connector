import { Router } from "express";
import { requireSession } from "../auth/session.js";
import { listAuditEntries } from "../db/audit.js";
import { actionLabel } from "../services/audit.js";

// Den indloggede brugers egne afsluttede handlinger fra audit-loggen (Handlinger-modulet i webappen).

export const auditRouter = Router();

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const LOOKBACK_DAYS = 90;

auditRouter.get("/api/audit", requireSession, async (req, res, next) => {
  try {
    const requested = Number(req.query.limit);
    const limit = Number.isInteger(requested) && requested > 0 ? Math.min(requested, MAX_LIMIT) : DEFAULT_LIMIT;
    const since = new Date(Date.now() - LOOKBACK_DAYS * 86_400_000);
    // audit_log.user_id er brugerens email (samme id som tools bruger), se tools/audit.ts.
    const entries = await listAuditEntries(res.locals.userId as string, since, undefined, limit);
    res.json({
      entries: entries.map((e) => ({
        id: e.id,
        createdAt: e.created_at,
        connector: e.connector,
        toolName: e.tool_name,
        description: e.description ?? actionLabel(e.action),
        confirmed: Boolean(e.confirmed),
        channel: typeof e.metadata?.channel === "string" ? e.metadata.channel : null,
      })),
    });
  } catch (err) {
    next(err);
  }
});

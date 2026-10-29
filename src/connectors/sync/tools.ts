import * as z from "zod/v4";
import { defineOpenTool, type ConnectorTool } from "../../tools/types.js";
import { getLatestSyncJobs } from "../../db/sync.js";
import { getUserByEmail, hasAccess } from "../../db/users.js";
import { DEFAULT_TIME_ZONE } from "../../lib/format.js";

// Status for den automatiske sync (jobs/scheduler.ts) for brugerens organisation. Kun læsning: sync startes aldrig herfra.

export const getSyncStatusSchema = z.object({});

const ENTITY_NAMES: Record<string, string> = { contacts: "kontakter", invoices: "fakturaer", products: "produkter" };
const STATUS_NAMES: Record<string, string> = { pending: "venter", running: "kører", completed: "gennemført", failed: "fejlet" };
const CONNECTOR_NAMES: Record<string, string> = { dinero: "Dinero" };

const formatTime = (iso: string) => new Intl.DateTimeFormat("da-DK", { dateStyle: "medium", timeStyle: "short", timeZone: DEFAULT_TIME_ZONE }).format(new Date(iso));

async function getSyncStatus(userId: string): Promise<string> {
  const user = await getUserByEmail(userId);
  if (!hasAccess(user)) return "Brugeren har ikke adgang.";
  if (!user.orgId) return "Sync kræver, at brugeren tilhører en organisation.";

  const jobs = await getLatestSyncJobs(user.orgId);
  if (!jobs.length) return "Der er endnu ikke synkroniseret data fra eksterne systemer for organisationen.";

  const lines = jobs.map((job) => {
    const name = `${CONNECTOR_NAMES[job.connector] ?? job.connector}, ${ENTITY_NAMES[job.entity] ?? job.entity}`;
    const status = STATUS_NAMES[job.status] ?? job.status;
    const when = job.completedAt ? formatTime(job.completedAt) : job.startedAt ? `startet ${formatTime(job.startedAt)}` : "ikke startet";
    return `- ${name}: ${status} ${when}, ${job.recordsSynced} records${job.error ? ` (fejl: ${job.error})` : ""}`;
  });
  return [`Seneste sync for organisationen (kører automatisk hver 4. time):`, ...lines].join("\n");
}

export const syncTools: ConnectorTool[] = [
  defineOpenTool({
    name: "get_sync_status",
    auditAction: "sync.status",
    description: "Viser hvornår data sidst blev synkroniseret fra eksterne systemer",
    schema: getSyncStatusSchema,
    annotations: { title: "Sync-status", readOnlyHint: true, openWorldHint: false },
    run: (userId) => getSyncStatus(userId),
  }),
];

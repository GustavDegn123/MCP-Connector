import cron from "node-cron";
import { DEFAULT_TIME_ZONE } from "../lib/format.js";
import { Sentry } from "../lib/sentry.js";
import { cleanupExpiredData } from "./cleanup.js";
import { scanAllInboxes } from "./inbox-scan.js";
import { notifyJobFailure } from "./notifications.js";
import { syncAllOrganizations } from "./sync-all.js";

// Planlagte kørsler: sync af regnskabssystemer og salgsagenten (jobs/inbox-scan.ts). Startes fra index.ts i produktion
// (eller med ENABLE_SYNC=true). For sync er det en fallback; den primære trigger er POST /api/sync/trigger (api/sync.ts).
// Selve kørslerne ligger i sync-all.ts og inbox-scan.ts.

// Kl. 6, 12 og 18 dansk tid: organisationer med standardintervallet. Hvert kvarter: organisationer med eget interval
// (Datasynkronisering på Agenter-siden), når deres interval er gået.
export const SYNC_SCHEDULE = "0 6,12,18 * * *";
export const SYNC_INTERVAL_SCHEDULE = "*/15 * * * *";
// Salgsagenten: morgenkørslen er fuld (inkl. opfølgning og betalingspåmindelser), de to andre kun scanning og håndtering.
export const SALES_FULL_SCHEDULE = "0 6 * * *";
export const SALES_SCAN_SCHEDULE = "0 12,18 * * *";
// Kl. 3 om natten dansk tid: sletning af udløbne tokens, koder og login-links (jobs/cleanup.ts).
export const CLEANUP_SCHEDULE = "0 3 * * *";

// Kører jobbet; en fejl logges, sendes til Sentry og mailes (notifications.ts), men kastes ikke videre.
async function runJob(jobName: string, tag: string, job: () => Promise<unknown>): Promise<void> {
  try {
    await job();
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    console.error(`${new Date().toISOString()} [${tag}] Scheduled ${jobName} failed: ${error.message}`);
    Sentry.captureException(error, { extra: { job: jobName } });
    await notifyJobFailure(jobName, error);
  }
}

// Kører den allerede (fx startet af endpointet), springes tick'et over.
export function runScheduledSync(trigger: "scheduler" | "interval" = "scheduler"): Promise<void> {
  return runJob(trigger === "interval" ? "accounting-sync-interval" : "accounting-sync", "Sync", () => syncAllOrganizations(trigger));
}

// null fra scanAllInboxes: en kørsel er allerede i gang, og tick'et springes over. Organisationernes kørselsplan afgør, hvem der køres.
export function runScheduledSalesAgent(full: boolean): Promise<void> {
  return runJob(full ? "sales-agent-full" : "sales-agent", "Salgsagent", () => scanAllInboxes({ full, scheduled: true }));
}

export function runScheduledCleanup(): Promise<void> {
  return runJob("cleanup-expired", "Cleanup", cleanupExpiredData);
}

export function startSyncScheduler(): void {
  cron.schedule(SYNC_SCHEDULE, () => runScheduledSync("scheduler"), { name: "accounting-sync", timezone: DEFAULT_TIME_ZONE, noOverlap: true });
  cron.schedule(SYNC_INTERVAL_SCHEDULE, () => runScheduledSync("interval"), { name: "accounting-sync-interval", timezone: DEFAULT_TIME_ZONE, noOverlap: true });
  cron.schedule(SALES_FULL_SCHEDULE, () => runScheduledSalesAgent(true), { name: "sales-agent-full", timezone: DEFAULT_TIME_ZONE, noOverlap: true });
  cron.schedule(SALES_SCAN_SCHEDULE, () => runScheduledSalesAgent(false), { name: "sales-agent", timezone: DEFAULT_TIME_ZONE, noOverlap: true });
  cron.schedule(CLEANUP_SCHEDULE, runScheduledCleanup, { name: "cleanup-expired", timezone: DEFAULT_TIME_ZONE, noOverlap: true });
  console.log(`${new Date().toISOString()} [Sync] Scheduler started: sync and sales agent at 06, 12 and 18 (${DEFAULT_TIME_ZONE}); full sales pipeline at 06; cleanup at 03`);
}

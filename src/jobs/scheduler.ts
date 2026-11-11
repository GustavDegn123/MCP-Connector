import cron from "node-cron";
import { DEFAULT_TIME_ZONE } from "../lib/format.js";
import { scanAllInboxes } from "./inbox-scan.js";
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

const logError = (tag: string, message: string) => console.error(`${new Date().toISOString()} [${tag}] ${message}`);

// Kører den allerede (fx startet af endpointet), springes tick'et over.
export async function runScheduledSync(trigger: "scheduler" | "interval" = "scheduler"): Promise<void> {
  try {
    await syncAllOrganizations(trigger);
  } catch (err) {
    logError("Sync", `Scheduled sync failed: ${err instanceof Error ? err.message : err}`);
  }
}

// null fra scanAllInboxes: en kørsel er allerede i gang, og tick'et springes over. Organisationernes kørselsplan afgør, hvem der køres.
export async function runScheduledSalesAgent(full: boolean): Promise<void> {
  try {
    await scanAllInboxes({ full, scheduled: true });
  } catch (err) {
    logError("Salgsagent", `Scheduled run failed: ${err instanceof Error ? err.message : err}`);
  }
}

export function startSyncScheduler(): void {
  cron.schedule(SYNC_SCHEDULE, () => runScheduledSync("scheduler"), { name: "accounting-sync", timezone: DEFAULT_TIME_ZONE, noOverlap: true });
  cron.schedule(SYNC_INTERVAL_SCHEDULE, () => runScheduledSync("interval"), { name: "accounting-sync-interval", timezone: DEFAULT_TIME_ZONE, noOverlap: true });
  cron.schedule(SALES_FULL_SCHEDULE, () => runScheduledSalesAgent(true), { name: "sales-agent-full", timezone: DEFAULT_TIME_ZONE, noOverlap: true });
  cron.schedule(SALES_SCAN_SCHEDULE, () => runScheduledSalesAgent(false), { name: "sales-agent", timezone: DEFAULT_TIME_ZONE, noOverlap: true });
  console.log(`${new Date().toISOString()} [Sync] Scheduler started: sync and sales agent at 06, 12 and 18 (${DEFAULT_TIME_ZONE}); full sales pipeline at 06`);
}

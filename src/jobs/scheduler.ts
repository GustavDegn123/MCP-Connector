import cron from "node-cron";
import { DEFAULT_TIME_ZONE } from "../lib/format.js";
import { syncAllOrganizations } from "./sync-all.js";

// Fallback for den automatiske sync: den primære trigger er POST /api/sync/trigger (api/sync.ts).
// Startes fra index.ts i produktion (eller med ENABLE_SYNC=true). Selve kørslen ligger i sync-all.ts.

// Kl. 6, 12 og 18 dansk tid.
export const SYNC_SCHEDULE = "0 6,12,18 * * *";

const logError = (message: string) => console.error(`${new Date().toISOString()} [Sync] ${message}`);

// Kører den allerede (fx startet af endpointet), springes tick'et over.
export async function runScheduledSync(): Promise<void> {
  try {
    await syncAllOrganizations("scheduler");
  } catch (err) {
    logError(`Scheduled sync failed: ${err instanceof Error ? err.message : err}`);
  }
}

export function startSyncScheduler(): void {
  cron.schedule(SYNC_SCHEDULE, runScheduledSync, { name: "accounting-sync", timezone: DEFAULT_TIME_ZONE, noOverlap: true });
  console.log(`${new Date().toISOString()} [Sync] Scheduler started, running at 06, 12 and 18 (${DEFAULT_TIME_ZONE})`);
}

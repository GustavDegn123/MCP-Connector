import cron from "node-cron";
import { getOrganization } from "../db/organizations.js";
import { listOrgIdsWithDineroConnection } from "../db/supabase.js";
import { DEFAULT_TIME_ZONE } from "../lib/format.js";
import { syncDinero } from "./sync-dinero.js";

// Automatisk sync af eksterne systemer. Startes fra index.ts i produktion (eller med ENABLE_SYNC=true).
// Organisationerne synkroniseres én ad gangen, så kaldene mod Dinero ikke ramler ind i rate limit (60 pr. minut pr. nøgle).

export const SYNC_SCHEDULE = "0 */4 * * *";

const log = (message: string) => console.log(`${new Date().toISOString()} [Sync] ${message}`);
const logError = (message: string) => console.error(`${new Date().toISOString()} [Sync] ${message}`);

// Navn og id i loggen; navnet er kun til læsning, så et fejlet opslag giver bare id'et.
async function orgLabel(orgId: string): Promise<string> {
  const org = await getOrganization(orgId).catch(() => null);
  return org ? `${org.name} (${orgId})` : orgId;
}

// En kørsel tager typisk sekunder, men kan tage lang tid ved mange fakturaer; noOverlap springer et tick over,
// hvis den forrige kørsel ikke er færdig.
export async function runScheduledSync(): Promise<void> {
  let orgIds: string[];
  try {
    orgIds = await listOrgIdsWithDineroConnection();
  } catch (err) {
    logError(`Kunne ikke hente organisationer med Dinero: ${err instanceof Error ? err.message : err}`);
    return;
  }

  for (const orgId of orgIds) {
    const label = await orgLabel(orgId);
    log(`Started for org ${label}`);
    try {
      const result = await syncDinero(orgId);
      if (result.dineroOrganization === null) {
        log(`Skipped org ${label}: ingen aktiv Dinero-forbindelse`);
        continue;
      }
      for (const warning of result.warnings) log(`Advarsel for org ${label}: ${warning}`);
      // Kun hvis mindst én entity kom igennem; ellers står fejlene alene.
      if (Object.keys(result.synced).length) {
        const { contacts = 0, invoices = 0, products = 0 } = result.synced;
        const linked = result.autoLinked === null ? "" : `, ${result.autoLinked} invoices auto-linked to projects`;
        log(`Completed: ${contacts} contacts, ${invoices} invoices, ${products} products${linked}`);
      }
      for (const { entity, error } of result.failed) logError(`Failed for org ${label} (${entity}): ${error}`);
    } catch (err) {
      logError(`Failed for org ${label}: ${err instanceof Error ? err.message : err}`);
    }
  }
}

export function startSyncScheduler(): void {
  cron.schedule(SYNC_SCHEDULE, runScheduledSync, { name: "dinero-sync", timezone: DEFAULT_TIME_ZONE, noOverlap: true });
  log("Scheduler started, running every 4 hours");
}

import { getOrganization } from "../db/organizations.js";
import { autoLinkInvoices } from "../db/project-invoices.js";
import { listOrgIdsWithConnection } from "../db/supabase.js";
import { syncDinero } from "./sync-dinero.js";
import { syncEconomic } from "./sync-economic.js";
import type { ConnectorSyncResult } from "./sync-entities.js";
import { warnOnFailure } from "../lib/log.js";

// Sync af alle organisationers regnskabssystemer. Primær trigger er POST /api/sync/trigger (api/sync.ts); scheduleren
// (jobs/scheduler.ts) er fallback. Organisationerne synkroniseres én ad gangen, så kaldene holder sig under API'ernes rate limits,
// og der kører højst én sync ad gangen i processen, uanset hvem der starter den.

export interface OrgSyncResult {
  orgId: string;
  orgName: string | null;
  // null: organisationen har ikke forbundet systemet.
  dinero: ConnectorSyncResult | null;
  economic: ConnectorSyncResult | null;
  // Nye koblinger mellem fakturaer og sager efter synken; null hvis koblingen ikke blev kørt eller fejlede.
  autoLinked: number | null;
  warnings: string[];
}

export type SyncTrigger = "scheduler" | "api";

const log = (message: string) => console.log(`${new Date().toISOString()} [Sync] ${message}`);
const logError = (message: string) => console.error(`${new Date().toISOString()} [Sync] ${message}`);
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

function logConnector(label: string, result: ConnectorSyncResult): void {
  const name = result.connector === "economic" ? "e-conomic" : "Dinero";
  if (result.account === null) return log(`Skipped ${name} for org ${label}: ingen aktiv forbindelse`);
  for (const warning of result.warnings) log(`Advarsel (${name}) for org ${label}: ${warning}`);
  // Kun hvis mindst én entity kom igennem; ellers står fejlene alene.
  if (Object.keys(result.synced).length) {
    const { contacts = 0, invoices = 0, products = 0 } = result.synced;
    log(`Completed ${name} for org ${label}: ${contacts} contacts, ${invoices} invoices, ${products} products`);
  }
  for (const { entity, error } of result.failed) logError(`Failed ${name} for org ${label} (${entity}): ${error}`);
}

// Én organisation: Dinero og e-conomic (hvis forbundet), derefter automatisk kobling af nye fakturaer til sager.
// Kaster aldrig; fejl står i resultatet.
export async function syncOrganization(orgId: string, connectors: { dinero: boolean; economic: boolean }): Promise<OrgSyncResult> {
  const org = await warnOnFailure(getOrganization(orgId), "Sync: organisationens navn kunne ikke hentes", null);
  const result: OrgSyncResult = { orgId, orgName: org?.name ?? null, dinero: null, economic: null, autoLinked: null, warnings: [] };
  const label = org ? `${org.name} (${orgId})` : orgId;
  log(`Started for org ${label}`);

  for (const [key, run] of [["dinero", syncDinero], ["economic", syncEconomic]] as const) {
    if (!connectors[key]) continue;
    try {
      result[key] = await run(orgId);
      logConnector(label, result[key]!);
    } catch (err) {
      result.warnings.push(`${key}: ${errorText(err)}`);
      logError(`Failed ${key} for org ${label}: ${errorText(err)}`);
    }
  }

  // Fejler koblingen (fx før migration 016 er kørt), er synken stadig gennemført; fejlen står som advarsel.
  if (result.dinero?.synced.invoices !== undefined || result.economic?.synced.invoices !== undefined) {
    try {
      result.autoLinked = (await autoLinkInvoices(orgId)).linked;
      if (result.autoLinked) log(`Auto-linked ${result.autoLinked} invoices to projects for org ${label}`);
    } catch (err) {
      result.warnings.push(`Automatisk kobling af fakturaer til sager fejlede: ${errorText(err)}`);
      logError(`Auto-link failed for org ${label}: ${errorText(err)}`);
    }
  }
  return result;
}

let running: Promise<OrgSyncResult[]> | null = null;

export function isSyncRunning(): boolean {
  return running !== null;
}

// Alle organisationer med en aktiv Dinero- eller e-conomic-forbindelse, én ad gangen. null, hvis en sync allerede kører.
export async function syncAllOrganizations(trigger: SyncTrigger): Promise<OrgSyncResult[] | null> {
  if (running) {
    log(`Sync already running; ${trigger} trigger skipped`);
    return null;
  }
  running = (async () => {
    const [dineroOrgs, economicOrgs] = await Promise.all([listOrgIdsWithConnection("dinero"), listOrgIdsWithConnection("economic")]);
    const orgIds = [...new Set([...dineroOrgs, ...economicOrgs])];
    log(`Sync started by ${trigger} for ${orgIds.length} organisations`);
    const results: OrgSyncResult[] = [];
    for (const orgId of orgIds) {
      results.push(await syncOrganization(orgId, { dinero: dineroOrgs.includes(orgId), economic: economicOrgs.includes(orgId) }));
    }
    return results;
  })();
  try {
    return await running;
  } finally {
    running = null;
  }
}

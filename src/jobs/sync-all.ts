import { AgentPausedError, type AgentSettings, DEFAULT_AGENT_SETTINGS, getAgentSettings, isPaused, type SyncInterval } from "../db/agent-settings.js";
import { acquireLock, activeLocks } from "../db/locks.js";
import { getOrganization } from "../db/organizations.js";
import { autoLinkInvoices } from "../db/project-invoices.js";
import { listOrgIdsWithConnection } from "../db/supabase.js";
import { getLatestSyncJobs } from "../db/sync.js";
import { syncDinero } from "./sync-dinero.js";
import { syncEconomic } from "./sync-economic.js";
import type { ConnectorSyncResult } from "./sync-entities.js";
import { logWarning, warnOnFailure } from "../lib/log.js";

// Sync af alle organisationers regnskabssystemer. Primær trigger er POST /api/sync/trigger (api/sync.ts); scheduleren
// (jobs/scheduler.ts) er fallback. Organisationerne synkroniseres én ad gangen, så kaldene holder sig under API'ernes rate limits,
// og der kører højst én sync ad gangen på tværs af alle maskiner, uanset hvem der starter den (lock i distributed_locks).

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

// scheduler: kl. 6, 12 og 18 (organisationer med three_daily); interval: hvert kvarter (organisationer med eget interval, når
// intervallet er gået); api: POST /api/sync/trigger (alle, der ikke er pauset eller sat til manuelt).
export type SyncTrigger = "scheduler" | "interval" | "api";

// Minutter mellem kørsler for intervallerne, der tjekkes hvert kvarter. Et par minutters slæk, så et kvarters-tick ikke
// rammer lige før intervallet er gået.
const INTERVAL_MINUTES: Partial<Record<SyncInterval, number>> = { quarter_hour: 15, hourly: 60, six_hours: 360, daily: 1440 };
const SLACK_MINUTES = 3;

// Skal organisationen synkroniseres ved denne trigger? lastSyncAt: seneste kørsels start (eller oprettelse).
export function syncDue(settings: Pick<AgentSettings, "paused" | "syncInterval">, trigger: SyncTrigger, lastSyncAt: string | null, now = new Date()): boolean {
  if (isPaused(settings, "sync") || settings.syncInterval === "manual") return false;
  if (trigger === "api") return true;
  if (trigger === "scheduler") return settings.syncInterval === "three_daily";
  const minutes = INTERVAL_MINUTES[settings.syncInterval];
  if (!minutes) return false;
  if (!lastSyncAt) return true;
  return now.getTime() - new Date(lastSyncAt).getTime() >= (minutes - SLACK_MINUTES) * 60_000;
}

// Seneste regnskabssync for organisationen (Dinero eller e-conomic), til intervallet og Agenter-siden.
export async function lastAccountingSync(orgId: string): Promise<{ at: string; status: string } | null> {
  const jobs = (await getLatestSyncJobs(orgId)).filter((job) => job.connector === "dinero" || job.connector === "economic");
  const latest = jobs.map((job) => ({ at: job.startedAt ?? job.createdAt, status: job.status })).sort((a, b) => b.at.localeCompare(a.at))[0];
  return latest ?? null;
}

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

// Én lock for alle syncs (planlagte og manuelle). scope er organisationen ved "Kør nu" og tom ved en kørsel af alle organisationer.
const SYNC_LOCK = "accounting-sync";

// Kører en sync, der omfatter organisationen (uden orgId: en hvilken som helst sync)?
export async function isSyncRunning(orgId?: string): Promise<boolean> {
  const locks = (await activeLocks(SYNC_LOCK)).filter((lock) => lock.key === SYNC_LOCK);
  return locks.some((lock) => !orgId || lock.scope === null || lock.scope === orgId);
}

// Fejler opslaget, bruges standarden, så en fejl i indstillingerne aldrig stopper synken.
function settingsOrDefault(orgId: string): Promise<AgentSettings> {
  return getAgentSettings(orgId).catch((err: unknown) => {
    logWarning(`[Sync] Indstillinger for org ${orgId} kunne ikke hentes; standarden bruges`, err);
    return DEFAULT_AGENT_SETTINGS;
  });
}

// Organisationer med en aktiv Dinero- eller e-conomic-forbindelse, hvis interval passer med triggeren, én ad gangen.
// null, hvis en sync allerede kører.
export async function syncAllOrganizations(trigger: SyncTrigger, now = new Date()): Promise<OrgSyncResult[] | null> {
  const lock = await acquireLock(SYNC_LOCK);
  if (!lock) {
    log(`Sync already running; ${trigger} trigger skipped`);
    return null;
  }
  try {
    const [dineroOrgs, economicOrgs] = await Promise.all([listOrgIdsWithConnection("dinero"), listOrgIdsWithConnection("economic")]);
    const due: string[] = [];
    for (const orgId of new Set([...dineroOrgs, ...economicOrgs])) {
      const settings = await settingsOrDefault(orgId);
      const last = trigger === "interval" ? await warnOnFailure(lastAccountingSync(orgId), "Sync: seneste kørsel kunne ikke hentes", null) : null;
      if (syncDue(settings, trigger, last?.at ?? null, now)) due.push(orgId);
    }
    if (due.length || trigger !== "interval") log(`Sync started by ${trigger} for ${due.length} organisations`);
    const results: OrgSyncResult[] = [];
    for (const orgId of due) {
      results.push(await syncOrganization(orgId, { dinero: dineroOrgs.includes(orgId), economic: economicOrgs.includes(orgId) }));
    }
    return results;
  } finally {
    await lock.release();
  }
}

export class NoAccountingConnectionError extends Error {}

// "Kør nu" for Datasynkronisering på Agenter-siden: kun den ene organisation, uanset interval. null, hvis en sync allerede kører.
// Kaster AgentPausedError, hvis synkroniseringen er pauset, og NoAccountingConnectionError, hvis organisationen hverken har
// Dinero eller e-conomic forbundet.
// only: kun det ene system ("Synkronisér nu" på et kort på Integrationssiden).
export async function syncOrganizationNow(orgId: string, only?: "dinero" | "economic"): Promise<OrgSyncResult | null> {
  const lock = await acquireLock(SYNC_LOCK, { scope: orgId });
  if (!lock) return null;
  try {
    if (isPaused(await settingsOrDefault(orgId), "sync")) throw new AgentPausedError("Datasynkroniseringen er pauset. Genoptag den for at køre den.");
    const [dineroOrgs, economicOrgs] = await Promise.all([listOrgIdsWithConnection("dinero"), listOrgIdsWithConnection("economic")]);
    const connectors = { dinero: dineroOrgs.includes(orgId) && only !== "economic", economic: economicOrgs.includes(orgId) && only !== "dinero" };
    if (!connectors.dinero && !connectors.economic) {
      const name = only === "dinero" ? "Dinero" : only === "economic" ? "e-conomic" : "Dinero eller e-conomic";
      throw new NoAccountingConnectionError(`Forbind ${name}, før der er noget at synkronisere.`);
    }
    return await syncOrganization(orgId, connectors);
  } finally {
    await lock.release();
  }
}

import { createSyncJob, type SyncEntity, updateSyncJob } from "../db/sync.js";

// Fælles for sync-jobbene (sync-dinero.ts, sync-economic.ts): hver entity får sit eget sync-job, så det fremgår præcis,
// hvad der fejlede, og en fejlet entity stopper ikke de næste (delvis succes).

export interface ConnectorSyncResult {
  orgId: string;
  connector: string;
  // Navnet på organisationen i regnskabssystemet; null: ingen brugbar forbindelse, så intet er forsøgt.
  account: string | null;
  synced: Partial<Record<SyncEntity, number>>;
  failed: { entity: SyncEntity; error: string }[];
  warnings: string[];
}

export function emptyResult(orgId: string, connector: string): ConnectorSyncResult {
  return { orgId, connector, account: null, synced: {}, failed: [], warnings: [] };
}

// Ét sync-job pr. entity: running → completed eller failed. Kaster aldrig; fejlen står i jobbet og i resultatet.
// errorText oversætter API-fejl som i connectorens tools, så de er til at handle på.
export async function runEntity(
  result: ConnectorSyncResult,
  entity: SyncEntity,
  errorText: (err: unknown) => string,
  sync: () => Promise<{ synced: number; error?: string }>,
): Promise<void> {
  let jobId: string | undefined;
  try {
    jobId = await createSyncJob(result.orgId, result.connector, entity);
    const { synced, error } = await sync();
    result.synced[entity] = synced;
    await updateSyncJob(jobId, { status: error ? "failed" : "completed", records_synced: synced, error: error ?? null, completed_at: new Date().toISOString() });
    if (error) result.failed.push({ entity, error });
  } catch (err) {
    const error = errorText(err);
    result.failed.push({ entity, error });
    if (jobId) {
      await updateSyncJob(jobId, { status: "failed", error, completed_at: new Date().toISOString() }).catch((updateErr) =>
        console.error(`[Sync] Kunne ikke markere sync-job ${jobId} som fejlet:`, updateErr),
      );
    }
  }
}

// Fejlbesked til sync_jobs.error for enkelte poster, der ikke kunne hentes; resten er gemt.
export function partialError(what: string, failed: string[]): string | undefined {
  if (!failed.length) return undefined;
  const shown = failed.slice(0, 5).join("; ");
  return `${failed.length} ${what} kunne ikke hentes: ${shown}${failed.length > 5 ? " …" : ""}`;
}

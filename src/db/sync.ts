import { DEFAULT_TIME_ZONE } from "../lib/format.js";
import { toNumber } from "../lib/parse.js";
import { syncDb } from "./supabase.js";

// Synkroniserede data fra eksterne systemer (sync-schemaet): kontakter, fakturaer og produkter pr. organisation og kilde,
// plus en log over sync-kørsler (sync_jobs). Serveren bruger service-nøglen, så alle opslag filtrerer på org_id.
// Rækkerne er unikke på (org_id, source, external_id); upserts opdaterer en eksisterende række og sætter synced_at.

export type SyncStatus = "pending" | "running" | "completed" | "failed";
export type SyncEntity = "contacts" | "invoices" | "products";
// sync_jobs logger også indbakke-agentens scanninger (connector "outlook"); seneste gennemførte scanning er næste scannings starttid.
export type JobEntity = SyncEntity | "inbox-scan";

export interface SyncJob {
  id: string;
  orgId: string;
  connector: string;
  entity: string;
  status: string;
  startedAt: string | null;
  completedAt: string | null;
  recordsSynced: number;
  error: string | null;
  createdAt: string;
}

export interface SyncJobUpdate {
  status?: SyncStatus;
  records_synced?: number;
  error?: string | null;
  completed_at?: string | null;
}

export interface SyncedContactData {
  name: string;
  contactPerson?: string | null;
  email?: string | null;
  phone?: string | null;
  address?: string | null;
  city?: string | null;
  zip?: string | null;
  rawData?: unknown;
}

export interface SyncedInvoiceData {
  contactExternalId?: string | null;
  invoiceNumber?: string | null;
  status?: string | null;
  amount?: number | null;
  currency?: string | null;
  // YYYY-MM-DD
  invoiceDate?: string | null;
  dueDate?: string | null;
  paidDate?: string | null;
  lines?: unknown;
  rawData?: unknown;
}

export interface SyncedProductData {
  name: string;
  unit?: string | null;
  unitPrice?: number | null;
  rawData?: unknown;
}

export interface SyncedContact extends SyncedContactData {
  id: string;
  orgId: string;
  source: string;
  externalId: string;
  syncedAt: string;
}

export interface SyncedInvoice extends SyncedInvoiceData {
  id: string;
  orgId: string;
  source: string;
  externalId: string;
  syncedAt: string;
}

// Fakturastatus på tværs af kilderne: Dinero gemmer fx "Paid", "Booked", "Overdue", "Draft"; e-conomic "paid", "sent", "overdue".
export const INVOICE_STATES = ["paid", "overdue", "sent", "draft"] as const;
export type InvoiceState = (typeof INVOICE_STATES)[number];

// I dag som YYYY-MM-DD i dansk tid (sv-SE giver ISO-formatet).
export const today = () => new Intl.DateTimeFormat("sv-SE", { timeZone: DEFAULT_TIME_ZONE }).format(new Date());

// En sendt faktura med passeret forfaldsdato er forfalden, også hvis den forfaldt efter seneste sync.
export function invoiceState(invoice: { status?: string | null; dueDate?: string | null }, now = today()): InvoiceState {
  const status = (invoice.status ?? "").toLowerCase();
  if (status === "draft") return "draft";
  if (status === "paid" || status === "overpaid") return "paid";
  if (status === "overdue") return "overdue";
  return invoice.dueDate && invoice.dueDate < now ? "overdue" : "sent";
}

const JOB_COLUMNS = "id, org_id, connector, entity, status, started_at, completed_at, records_synced, error, created_at";
const CONTACT_COLUMNS = "id, org_id, source, external_id, name, contact_person, email, phone, address, city, zip, raw_data, synced_at";
const INVOICE_COLUMNS =
  "id, org_id, source, external_id, contact_external_id, invoice_number, status, amount, currency, invoice_date, due_date, paid_date, lines, raw_data, synced_at";
const INVOICE_LEAN_COLUMNS = "id, org_id, source, external_id, contact_external_id, invoice_number, status, amount, currency, invoice_date, due_date, paid_date, synced_at";
const CONFLICT = "org_id,source,external_id";
// PostgREST-requests holdes under en fornuftig størrelse; raw_data kan fylde.
const UPSERT_BATCH = 200;
const PAGE = 1000;


function toJob(row: any): SyncJob {
  return {
    id: row.id,
    orgId: row.org_id,
    connector: row.connector,
    entity: row.entity,
    status: row.status ?? "pending",
    startedAt: row.started_at,
    completedAt: row.completed_at,
    recordsSynced: row.records_synced ?? 0,
    error: row.error,
    createdAt: row.created_at,
  };
}

function toContact(row: any): SyncedContact {
  return {
    id: row.id,
    orgId: row.org_id,
    source: row.source,
    externalId: row.external_id,
    name: row.name,
    contactPerson: row.contact_person,
    email: row.email,
    phone: row.phone,
    address: row.address,
    city: row.city,
    zip: row.zip,
    rawData: row.raw_data,
    syncedAt: row.synced_at,
  };
}

function toInvoice(row: any): SyncedInvoice {
  return {
    id: row.id,
    orgId: row.org_id,
    source: row.source,
    externalId: row.external_id,
    contactExternalId: row.contact_external_id,
    invoiceNumber: row.invoice_number,
    status: row.status,
    amount: toNumber(row.amount),
    currency: row.currency,
    invoiceDate: row.invoice_date,
    dueDate: row.due_date,
    paidDate: row.paid_date,
    lines: row.lines,
    rawData: row.raw_data,
    syncedAt: row.synced_at,
  };
}

// --- Sync-kørsler ---

// Jobbet starter som running; returnerer jobbets id.
export async function createSyncJob(orgId: string, connector: string, entity: JobEntity): Promise<string> {
  const { data, error } = await syncDb()
    .from("sync_jobs")
    .insert({ org_id: orgId, connector, entity, status: "running", started_at: new Date().toISOString() })
    .select("id")
    .single();
  if (error) throw new Error(`Kunne ikke oprette sync-job: ${error.message}`);
  return data.id as string;
}

export async function updateSyncJob(jobId: string, update: SyncJobUpdate): Promise<void> {
  const { error } = await syncDb().from("sync_jobs").update(update).eq("id", jobId);
  if (error) throw new Error(`Kunne ikke opdatere sync-job: ${error.message}`);
}

// Med status: seneste kørsel med netop den status (fx seneste gennemførte).
export async function getLatestSyncJob(orgId: string, connector: string, entity: JobEntity, status?: SyncStatus): Promise<SyncJob | null> {
  let query = syncDb().from("sync_jobs").select(JOB_COLUMNS).eq("org_id", orgId).eq("connector", connector).eq("entity", entity);
  if (status) query = query.eq("status", status);
  const { data, error } = await query
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`Kunne ikke hente sync-job: ${error.message}`);
  return data ? toJob(data) : null;
}

// De seneste kørsler af ét job for organisationen, nyeste først.
export async function listSyncJobs(orgId: string, connector: string, entity: JobEntity, limit = 20): Promise<SyncJob[]> {
  const { data, error } = await syncDb()
    .from("sync_jobs")
    .select(JOB_COLUMNS)
    .eq("org_id", orgId)
    .eq("connector", connector)
    .eq("entity", entity)
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error) throw new Error(`Kunne ikke hente sync-jobs: ${error.message}`);
  return (data ?? []).map(toJob);
}

// Én side af kørsler for flere connectors og entities (aktivitetsloggen på Agenter-siden): oprettet før before, nyeste først.
export async function listSyncJobsPage(orgId: string, connectors: string[], entities: string[], options: { before?: string; limit: number }): Promise<SyncJob[]> {
  if (!connectors.length || !entities.length) return [];
  let query = syncDb().from("sync_jobs").select(JOB_COLUMNS).eq("org_id", orgId).in("connector", connectors).in("entity", entities);
  if (options.before) query = query.lt("created_at", options.before);
  const { data, error } = await query.order("created_at", { ascending: false }).limit(options.limit);
  if (error) throw new Error(`Kunne ikke hente sync-jobs: ${error.message}`);
  return (data ?? []).map(toJob);
}

// Seneste kørsel pr. connector og entity for organisationen, sorteret på connector og entity.
export async function getLatestSyncJobs(orgId: string): Promise<SyncJob[]> {
  const { data, error } = await syncDb().from("sync_jobs").select(JOB_COLUMNS).eq("org_id", orgId).order("created_at", { ascending: false }).limit(500);
  if (error) throw new Error(`Kunne ikke hente sync-jobs: ${error.message}`);
  const latest = new Map<string, SyncJob>();
  for (const job of (data ?? []).map(toJob)) {
    const key = `${job.connector}/${job.entity}`;
    if (!latest.has(key)) latest.set(key, job);
  }
  return [...latest.values()].sort((a, b) => a.connector.localeCompare(b.connector) || a.entity.localeCompare(b.entity));
}

// --- Upserts: én række eller mange i batches (sync-jobbet bruger batch-varianterne) ---

async function upsertRows(table: "contacts" | "invoices" | "products", rows: Record<string, unknown>[]): Promise<number> {
  const syncedAt = new Date().toISOString();
  for (let i = 0; i < rows.length; i += UPSERT_BATCH) {
    const batch = rows.slice(i, i + UPSERT_BATCH).map((row) => ({ ...row, synced_at: syncedAt }));
    const { error } = await syncDb().from(table).upsert(batch, { onConflict: CONFLICT });
    if (error) throw new Error(`Kunne ikke gemme ${table}: ${error.message}`);
  }
  return rows.length;
}

const contactRow = (orgId: string, source: string, externalId: string, d: SyncedContactData) => ({
  org_id: orgId,
  source,
  external_id: externalId,
  // Kilderne kan have mellemrum før eller efter navnet (fx " Fjord Rådgivning A/S" i Dinero).
  name: d.name.trim(),
  contact_person: d.contactPerson ?? null,
  email: d.email ?? null,
  phone: d.phone ?? null,
  address: d.address ?? null,
  city: d.city ?? null,
  zip: d.zip ?? null,
  raw_data: d.rawData ?? null,
});

const invoiceRow = (orgId: string, source: string, externalId: string, d: SyncedInvoiceData) => ({
  org_id: orgId,
  source,
  external_id: externalId,
  contact_external_id: d.contactExternalId ?? null,
  invoice_number: d.invoiceNumber ?? null,
  status: d.status ?? null,
  amount: d.amount ?? null,
  currency: d.currency ?? "DKK",
  invoice_date: d.invoiceDate ?? null,
  due_date: d.dueDate ?? null,
  paid_date: d.paidDate ?? null,
  lines: d.lines ?? null,
  raw_data: d.rawData ?? null,
});

const productRow = (orgId: string, source: string, externalId: string, d: SyncedProductData) => ({
  org_id: orgId,
  source,
  external_id: externalId,
  name: d.name,
  unit: d.unit ?? null,
  unit_price: d.unitPrice ?? null,
  raw_data: d.rawData ?? null,
});

export async function upsertContact(orgId: string, source: string, externalId: string, data: SyncedContactData): Promise<void> {
  await upsertRows("contacts", [contactRow(orgId, source, externalId, data)]);
}

export async function upsertInvoice(orgId: string, source: string, externalId: string, data: SyncedInvoiceData): Promise<void> {
  await upsertRows("invoices", [invoiceRow(orgId, source, externalId, data)]);
}

export async function upsertProduct(orgId: string, source: string, externalId: string, data: SyncedProductData): Promise<void> {
  await upsertRows("products", [productRow(orgId, source, externalId, data)]);
}

export function upsertContacts(orgId: string, source: string, records: { externalId: string; data: SyncedContactData }[]): Promise<number> {
  return upsertRows("contacts", records.map((r) => contactRow(orgId, source, r.externalId, r.data)));
}

export function upsertInvoices(orgId: string, source: string, records: { externalId: string; data: SyncedInvoiceData }[]): Promise<number> {
  return upsertRows("invoices", records.map((r) => invoiceRow(orgId, source, r.externalId, r.data)));
}

export function upsertProducts(orgId: string, source: string, records: { externalId: string; data: SyncedProductData }[]): Promise<number> {
  return upsertRows("products", records.map((r) => productRow(orgId, source, r.externalId, r.data)));
}

// --- Opslag ---

// PostgREST returnerer højst 1000 rækker pr. kald, så der hentes i sider.
async function allPages<T>(fetchPage: (from: number, to: number) => PromiseLike<{ data: any[] | null; error: { message: string } | null }>, map: (row: any) => T): Promise<T[]> {
  const items: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await fetchPage(from, from + PAGE - 1);
    if (error) throw new Error(`Kunne ikke hente synkroniserede data: ${error.message}`);
    items.push(...(data ?? []).map(map));
    if ((data ?? []).length < PAGE) return items;
  }
}

// Uden source: alle kilder.
export function getSyncedContacts(orgId: string, source?: string): Promise<SyncedContact[]> {
  return allPages((from, to) => {
    let query = syncDb().from("contacts").select(CONTACT_COLUMNS).eq("org_id", orgId);
    if (source) query = query.eq("source", source);
    return query.order("name", { ascending: true }).order("id").range(from, to);
  }, toContact);
}

// Én kontakt ud fra kilde og eksternt id (fx fakturaens contact_external_id); null hvis den ikke findes i organisationen.
export async function getSyncedContact(orgId: string, source: string, externalId: string): Promise<SyncedContact | null> {
  const { data, error } = await syncDb().from("contacts").select(CONTACT_COLUMNS).eq("org_id", orgId).eq("source", source).eq("external_id", externalId).maybeSingle();
  if (error) throw new Error(`Kunne ikke hente kontakt: ${error.message}`);
  return data ? toContact(data) : null;
}

// from/to er fakturadatoer (YYYY-MM-DD, inklusive). Nyeste først. Uden source: alle kilder. lean: uden lines og rawData, som kan fylde meget.
export function getSyncedInvoices(orgId: string, source?: string, filter: { from?: string; to?: string; lean?: boolean } = {}): Promise<SyncedInvoice[]> {
  return allPages((from, to) => {
    let query = syncDb().from("invoices").select(filter.lean ? INVOICE_LEAN_COLUMNS : INVOICE_COLUMNS).eq("org_id", orgId);
    if (source) query = query.eq("source", source);
    if (filter.from) query = query.gte("invoice_date", filter.from);
    if (filter.to) query = query.lte("invoice_date", filter.to);
    return query.order("invoice_date", { ascending: false, nullsFirst: false }).order("id").range(from, to);
  }, toInvoice);
}

// Bestemte fakturaer (sync.invoices.id); id'er fra andre organisationer findes ikke.
export async function getSyncedInvoicesByIds(orgId: string, ids: string[]): Promise<SyncedInvoice[]> {
  if (!ids.length) return [];
  const { data, error } = await syncDb().from("invoices").select(INVOICE_COLUMNS).eq("org_id", orgId).in("id", ids);
  if (error) throw new Error(`Kunne ikke hente fakturaer: ${error.message}`);
  return (data ?? []).map(toInvoice);
}

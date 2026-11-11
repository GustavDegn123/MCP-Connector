import { getMinubaConnection } from "../../db/minuba-connections.js";
import { getOrdrestyringConnection } from "../../db/ordrestyring-connections.js";
import { getSyncedContacts, getSyncedInvoices, type InvoiceState, invoiceState, type SyncedInvoice, today } from "../../db/sync.js";
import { decryptSecret } from "../../lib/encryption.js";
import { errorMessage } from "../../lib/log.js";
import { createMinubaApi, keyMode } from "../minuba/auth.js";
import type { MinubaApi } from "../minuba/types.js";
import { createOrdrestyringClient, isDemoMode } from "../ordrestyring/auth.js";
import type { OrdrestyringApi } from "../ordrestyring/types.js";

// Økonomidata til Overblik fra de systemer, organisationen og brugeren har tilkoblet, i én form:
// - e-conomic og Dinero: synkroniserede fakturaer (sync.invoices) for hele organisationen. Beløbet er inkl. moms; beløbet
//   ekskl. moms læses fra rådata (e-conomic netAmount, Dinero TotalExclVat), når det findes.
// - Ordrestyring.dk og Minuba: hentes live med brugerens egen forbindelse. Kun rigtige forbindelser tæller; demo mode
//   (eksempeldata) springes over, så Overblik aldrig viser opdigtede tal. Ordrestyring giver også sagernes budget, Minuba
//   leverandørfakturaer (omkostninger ekskl. moms) og ordrernes titler. Begge giver sagernes afdeling og ledere (filtrene).
// Et system, der fejler, gør ikke resten ubrugeligt: fejlen står ved kilden, og de andre kilder bruges.

export const SOURCE_NAMES: Record<string, string> = {
  economic: "e-conomic",
  dinero: "Dinero",
  ordrestyring: "Ordrestyring.dk",
  minuba: "Minuba",
};

export interface ErpInvoice {
  source: string;
  number: string | null;
  customer: string | null;
  // YYYY-MM-DD
  date: string | null;
  dueDate: string | null;
  state: InvoiceState;
  // Beløb i DKK inkl. og ekskl. moms; net er null, hvis kilden ikke oplyser det.
  gross: number;
  net: number | null;
  // Sagen/ordren i ERP-systemet (Ordrestyring caseId, Minuba orderId).
  caseId: string | null;
}

export interface ErpCost {
  source: string;
  supplier: string;
  date: string | null;
  // DKK ekskl. moms.
  net: number;
  caseId: string | null;
}

export interface ErpCase {
  source: string;
  id: string;
  number: string;
  title: string;
  status: string;
  // DKK ekskl. moms; null uden budget.
  budget: number | null;
  customer: string | null;
  // Afdelingens navn og sagens ledere: Minubas ansvarlige på ordren, Ordrestyrings tilknyttede medarbejdere på sagen.
  department: string | null;
  leaders: string[];
}

export interface SourceStatus {
  key: string;
  name: string;
  ok: boolean;
  error?: string;
}

export interface ErpData {
  sources: SourceStatus[];
  invoices: ErpInvoice[];
  // Kun fra kilder, der leverer omkostninger (Minuba); tom ellers.
  costs: ErpCost[];
  hasCostSource: boolean;
  cases: ErpCase[];
}

const LIVE_TIMEOUT_MS = 15_000;

function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} svarede ikke inden for ${LIVE_TIMEOUT_MS / 1000} sekunder`)), LIVE_TIMEOUT_MS);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

// Beløbet ekskl. moms fra den synkroniserede fakturas rådata.
export function syncedNet(invoice: Pick<SyncedInvoice, "source" | "rawData">): number | null {
  const raw = (invoice.rawData ?? {}) as Record<string, unknown>;
  if (invoice.source === "economic") return num(raw.netAmount);
  if (invoice.source === "dinero") return num(raw.TotalExclVat);
  return null;
}

// Ordrestyring: Udkast, Sendt eller Betalt; Minuba: Kladde, Godkendt, Eksporteret eller Betalt. Forfalden ud fra forfaldsdato.
export function liveInvoiceState(status: string, dueDate: string | null, now = today()): InvoiceState {
  const s = status.toLowerCase();
  if (s === "udkast" || s === "kladde") return "draft";
  if (s === "betalt") return "paid";
  return dueDate && dueDate < now ? "overdue" : "sent";
}

async function syncedInvoices(orgId: string): Promise<{ invoices: ErpInvoice[]; sources: string[] }> {
  const [invoices, contacts] = await Promise.all([getSyncedInvoices(orgId), getSyncedContacts(orgId)]);
  const names = new Map(contacts.map((c) => [`${c.source}:${c.externalId}`, c.name]));
  const now = today();
  const result = invoices
    .filter((invoice) => (invoice.currency ?? "DKK") === "DKK")
    .map((invoice) => ({
      source: invoice.source,
      number: invoice.invoiceNumber ?? null,
      customer: invoice.contactExternalId ? (names.get(`${invoice.source}:${invoice.contactExternalId}`) ?? null) : null,
      date: invoice.invoiceDate ?? null,
      dueDate: invoice.dueDate ?? null,
      state: invoiceState(invoice, now),
      gross: invoice.amount ?? 0,
      net: syncedNet(invoice),
      caseId: null,
    }));
  return { invoices: result, sources: [...new Set(invoices.map((i) => i.source))] };
}

// Brugerens rigtige Ordrestyring-forbindelse; null uden forbindelse eller i demo mode.
async function liveOrdrestyring(userId: string): Promise<OrdrestyringApi | null> {
  const row = await getOrdrestyringConnection(userId);
  const token = row?.apiToken ? decryptSecret(row.apiToken) : null;
  return row && !isDemoMode(token) ? createOrdrestyringClient(token) : null;
}

async function liveMinuba(userId: string): Promise<MinubaApi | null> {
  const row = await getMinubaConnection(userId);
  if (!row) return null;
  const keys = { apiKey: row.apiKey ? decryptSecret(row.apiKey) : null, authKey: row.authKey ? decryptSecret(row.authKey) : null };
  return keyMode(keys) === "live" ? createMinubaApi(keys) : null;
}

async function ordrestyringData(client: OrdrestyringApi) {
  const [invoices, cases, debtors, departments, users] = await withTimeout(
    Promise.all([client.invoices(), client.cases(), client.debtors(), client.departments(), client.users()]),
    "Ordrestyring.dk",
  );
  const names = new Map(debtors.map((d) => [d.id, d.name]));
  const departmentNames = new Map(departments.map((d) => [d.id, d.name]));
  const userNames = new Map(users.map((u) => [u.id, u.name]));
  const now = today();
  return {
    invoices: invoices.map(
      (i): ErpInvoice => ({
        source: "ordrestyring",
        number: i.invoiceNumber,
        customer: names.get(i.debtorId) ?? null,
        date: i.date,
        dueDate: i.dueDate,
        state: liveInvoiceState(i.status, i.dueDate, now),
        gross: i.amountInclVat,
        net: i.amountExclVat,
        caseId: i.caseId === null ? null : String(i.caseId),
      }),
    ),
    cases: cases.map(
      (c): ErpCase => ({
        source: "ordrestyring",
        id: String(c.id),
        number: c.caseNumber,
        title: c.title,
        status: c.status,
        budget: c.budget,
        customer: c.debtorId === null ? null : (names.get(c.debtorId) ?? null),
        department: c.departmentId === null ? null : (departmentNames.get(c.departmentId) ?? null),
        leaders: c.assignedUserIds.map((id) => userNames.get(id)).filter((n): n is string => Boolean(n)),
      }),
    ),
  };
}

async function minubaData(client: MinubaApi) {
  const [invoices, supplierInvoices, customers, orders, departments, users] = await withTimeout(
    Promise.all([client.invoices(), client.supplierInvoices(), client.customers(), client.orders(), client.departments(), client.users()]),
    "Minuba",
  );
  const names = new Map(customers.map((c) => [c.id, c.name]));
  const departmentNames = new Map(departments.map((d) => [d.id, d.name]));
  const userNames = new Map(users.map((u) => [u.id, u.name]));
  const now = today();
  return {
    invoices: invoices.map(
      (i): ErpInvoice => ({
        source: "minuba",
        number: i.invoiceNumber,
        customer: names.get(i.clientId) ?? null,
        date: i.date,
        dueDate: i.dueDate,
        state: liveInvoiceState(i.status, i.dueDate, now),
        gross: i.amountInclVat,
        net: i.amountExclVat,
        caseId: i.orderId === null ? null : String(i.orderId),
      }),
    ),
    costs: supplierInvoices.map((s): ErpCost => ({ source: "minuba", supplier: s.supplierName, date: s.date, net: s.amountExclVat, caseId: s.orderId === null ? null : String(s.orderId) })),
    cases: orders.map(
      (o): ErpCase => ({
        source: "minuba",
        id: String(o.id),
        number: o.orderNumber,
        title: o.title,
        status: o.state,
        budget: o.fixedPrice,
        customer: o.clientId === null ? null : (names.get(o.clientId) ?? null),
        department: o.departmentId === null ? null : (departmentNames.get(o.departmentId) ?? null),
        leaders: o.responsibleUserId === null ? [] : [userNames.get(o.responsibleUserId)].filter((n): n is string => Boolean(n)),
      }),
    ),
  };
}

// Data hentes højst én gang i minuttet pr. bruger: Økonomi og indsigterne hentes samtidig og deler dem.
const CACHE_MS = 60_000;
const cache = new Map<string, { at: number; data: Promise<ErpData> }>();

export function clearErpCache(): void {
  cache.clear();
}

export function loadErpData(orgId: string, userId: string): Promise<ErpData> {
  const key = `${orgId}:${userId}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.data;
  const data = fetchErpData(orgId, userId);
  cache.set(key, { at: Date.now(), data });
  // En fejl må ikke blive hængende i cachen.
  data.catch(() => cache.delete(key));
  return data;
}

async function fetchErpData(orgId: string, userId: string): Promise<ErpData> {
  const result: ErpData = { sources: [], invoices: [], costs: [], hasCostSource: false, cases: [] };
  const [synced, ordrestyring, minuba] = await Promise.allSettled([syncedInvoices(orgId), liveOrdrestyring(userId), liveMinuba(userId)]);

  if (synced.status === "fulfilled") {
    result.invoices.push(...synced.value.invoices);
    for (const key of synced.value.sources) result.sources.push({ key, name: SOURCE_NAMES[key] ?? key, ok: true });
  } else {
    result.sources.push({ key: "sync", name: "Regnskabssystemet", ok: false, error: errorMessage(synced.reason) });
  }

  const live: Promise<void>[] = [];
  if (ordrestyring.status === "fulfilled" && ordrestyring.value) {
    live.push(
      ordrestyringData(ordrestyring.value).then(
        (data) => {
          result.invoices.push(...data.invoices);
          result.cases.push(...data.cases);
          result.sources.push({ key: "ordrestyring", name: SOURCE_NAMES.ordrestyring!, ok: true });
        },
        (err) => void result.sources.push({ key: "ordrestyring", name: SOURCE_NAMES.ordrestyring!, ok: false, error: errorMessage(err) }),
      ),
    );
  }
  if (minuba.status === "fulfilled" && minuba.value) {
    live.push(
      minubaData(minuba.value).then(
        (data) => {
          result.invoices.push(...data.invoices);
          result.costs.push(...data.costs);
          result.cases.push(...data.cases);
          result.hasCostSource = true;
          result.sources.push({ key: "minuba", name: SOURCE_NAMES.minuba!, ok: true });
        },
        (err) => void result.sources.push({ key: "minuba", name: SOURCE_NAMES.minuba!, ok: false, error: errorMessage(err) }),
      ),
    );
  }
  await Promise.all(live);
  return result;
}

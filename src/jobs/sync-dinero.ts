import { dineroError, type DineroClient } from "../connectors/dinero/auth.js";
import { orgDineroClient } from "../services/index.js";
import {
  CONTACT_FULL_FIELDS,
  type Contact,
  fetchAllPages,
  fetchContactPage,
  fetchInvoice,
  fetchInvoicePage,
  fetchProductPage,
  type Invoice,
  type InvoiceListItem,
} from "../connectors/dinero/api.js";
import { getSyncedInvoices, type SyncedInvoiceData, upsertContacts, upsertInvoices, upsertProducts } from "../db/sync.js";
import { type ConnectorSyncResult, emptyResult, partialError, runEntity } from "./sync-entities.js";

// Synkroniserer én organisations Dinero-data til sync-schemaet: kontakter, produkter og fakturaer, i den rækkefølge.
// Hver entity får sit eget sync-job, så det fremgår præcis, hvad der fejlede; en fejlet entity stopper ikke de næste.
// Køres af sync-orkestreringen (jobs/sync-all.ts) fra scheduleren eller POST /api/sync/trigger; brugeren starter aldrig en sync selv.

const CONNECTOR = "dinero";
const SOURCE = "dinero";

// Fejlbesked til sync_jobs.error: Dinero-fejl oversættes som i tools, så de er til at handle på.
function errorText(err: unknown): string {
  const translated = dineroError(err);
  return translated instanceof Error ? translated.message : String(translated);
}

// --- Kontakter ---

async function syncContacts(orgId: string, client: DineroClient): Promise<number> {
  const contacts = await fetchAllPages((page) => fetchContactPage(client, { ...page, fields: CONTACT_FULL_FIELDS }));
  return upsertContacts(
    orgId,
    SOURCE,
    contacts.map((c: Contact) => ({
      externalId: c.ContactGuid,
      data: {
        name: c.Name,
        contactPerson: c.AttPerson ?? null,
        email: c.Email ?? null,
        phone: c.Phone ?? null,
        address: c.Street ?? null,
        city: c.City ?? null,
        zip: c.ZipCode ?? null,
        rawData: c,
      },
    })),
  );
}

// --- Produkter ---

async function syncProducts(orgId: string, client: DineroClient): Promise<number> {
  const products = await fetchAllPages((page) => fetchProductPage(client, page));
  return upsertProducts(
    orgId,
    SOURCE,
    products.map((p) => ({
      externalId: p.ProductGuid,
      // Dinero tillader produkter uden navn; kolonnen er NOT NULL.
      data: { name: p.Name || p.ProductNumber || "(uden navn)", unit: p.Unit, unitPrice: p.BaseAmountValue, rawData: p },
    })),
  );
}

// --- Fakturaer ---

// Listen har ikke fakturalinjerne; de kræver ét kald pr. faktura (Dinero tillader 60 kald i minuttet).
// Derfor hentes detaljerne kun for nye fakturaer, kladder (kan ændres frit) og fakturaer, hvor status, beløb eller datoer
// har ændret sig siden sidste sync. Uændrede fakturaer beholder deres gemte linjer.
export function needsDetails(item: InvoiceListItem, existing: SyncedInvoiceData | undefined): boolean {
  if (!existing || existing.lines == null) return true;
  if (item.Status === "Draft") return true;
  return (
    existing.status !== (item.Status ?? null) ||
    existing.amount !== item.TotalInclVat ||
    existing.invoiceDate !== (item.Date ?? null) ||
    existing.dueDate !== (item.PaymentDate ?? null)
  );
}

// Beløb er inkl. moms i fakturaens valuta. PaymentDate er Dineros betalingsfrist (forfaldsdato), ikke datoen for betaling,
// som API'et ikke oplyser; paid_date står derfor tom.
function invoiceData(item: InvoiceListItem, detail: Invoice | null, existing: SyncedInvoiceData | undefined): SyncedInvoiceData {
  return {
    contactExternalId: item.ContactGuid ?? null,
    invoiceNumber: item.Number ? String(item.Number) : null, // Kladder har nummer 0, indtil de bogføres.
    status: item.Status ?? null,
    amount: item.TotalInclVat,
    currency: item.Currency ?? "DKK",
    invoiceDate: item.Date ?? null,
    dueDate: item.PaymentDate ?? null,
    paidDate: null,
    lines: detail ? detail.ProductLines : existing?.lines,
    rawData: detail ? { ...item, ...detail } : existing?.rawData,
  };
}

// Fakturaer, hvis detaljer ikke kunne hentes, springes over og nævnes i fejlen; resten gemmes.
async function syncInvoices(orgId: string, client: DineroClient): Promise<{ synced: number; error?: string }> {
  const [items, existingRows] = await Promise.all([fetchAllPages((page) => fetchInvoicePage(client, page)), getSyncedInvoices(orgId, SOURCE)]);
  const existing = new Map(existingRows.map((row) => [row.externalId, row]));

  const records: { externalId: string; data: SyncedInvoiceData }[] = [];
  const failed: string[] = [];
  for (const item of items) {
    const previous = existing.get(item.Guid);
    let detail: Invoice | null = null;
    if (needsDetails(item, previous)) {
      try {
        detail = await fetchInvoice(client, item.Guid);
      } catch (err) {
        failed.push(`${item.Number || item.Guid}: ${errorText(err)}`);
        continue;
      }
    }
    records.push({ externalId: item.Guid, data: invoiceData(item, detail, previous) });
  }

  const synced = await upsertInvoices(orgId, SOURCE, records);
  return { synced, error: partialError("fakturaer", failed) };
}

// --- Jobbet ---

export async function syncDinero(orgId: string): Promise<ConnectorSyncResult> {
  const result = emptyResult(orgId, CONNECTOR);
  // Forbindelsen findes kun via organisationens egne aktive brugere og kun med Dinero slået til (getOrgDineroConnection).
  const connection = await orgDineroClient(orgId);
  if (!connection) return result;
  result.account = connection.organizationName ?? "Dinero";
  if (connection.otherDineroOrganizations > 0) {
    result.warnings.push(`Brugerne har forbundet ${connection.otherDineroOrganizations + 1} forskellige Dinero-organisationer; kun den senest forbundne (${result.account}) synkroniseres.`);
  }

  const { client } = connection;
  await runEntity(result, "contacts", errorText, async () => ({ synced: await syncContacts(orgId, client) }));
  await runEntity(result, "products", errorText, async () => ({ synced: await syncProducts(orgId, client) }));
  await runEntity(result, "invoices", errorText, () => syncInvoices(orgId, client));
  return result;
}

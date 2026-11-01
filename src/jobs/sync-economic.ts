import { economicError, type EconomicClient } from "../connectors/economic/auth.js";
import { type BookedInvoice, type Customer, fetchBookedInvoice, getAllPages, getOrgEconomicClient, type Product } from "../connectors/economic/api.js";
import { getSyncedInvoices, type SyncedInvoiceData, upsertContacts, upsertInvoices, upsertProducts } from "../db/sync.js";
import { DEFAULT_TIME_ZONE } from "../lib/format.js";
import { type ConnectorSyncResult, emptyResult, partialError, runEntity } from "./sync-entities.js";

// Synkroniserer én organisations e-conomic-data til sync-schemaet: kunder (som kontakter), produkter og bogførte fakturaer,
// i den rækkefølge og med ét sync-job pr. entity (sync-entities.ts). Køres af sync-orkestreringen (jobs/sync-all.ts).
// Rate limit (100 kald pr. 10 sekunder pr. aftale) håndteres af economicRequest i connectors/economic/auth.ts.

const CONNECTOR = "economic";
const SOURCE = "economic";

function errorText(err: unknown): string {
  const translated = economicError(err);
  return translated instanceof Error ? translated.message : String(translated);
}

// I dag som YYYY-MM-DD i dansk tid (sv-SE giver ISO-formatet).
const today = () => new Intl.DateTimeFormat("sv-SE", { timeZone: DEFAULT_TIME_ZONE }).format(new Date());

// --- Kontakter (e-conomic-kunder) ---

async function syncContacts(orgId: string, client: EconomicClient): Promise<number> {
  const customers = await getAllPages<Customer>(client, "/customers");
  return upsertContacts(
    orgId,
    SOURCE,
    customers.map((c) => ({
      externalId: String(c.customerNumber),
      data: {
        name: c.name,
        email: c.email ?? null,
        phone: c.telephoneAndFaxNumber ?? c.mobilePhone ?? null,
        address: c.address ?? null,
        city: c.city ?? null,
        zip: c.zip ?? null,
        rawData: c,
      },
    })),
  );
}

// --- Produkter ---

async function syncProducts(orgId: string, client: EconomicClient): Promise<number> {
  const products = await getAllPages<Product>(client, "/products");
  return upsertProducts(
    orgId,
    SOURCE,
    products.map((p) => ({
      externalId: p.productNumber,
      data: { name: p.name || p.productNumber, unit: p.unit?.name ?? null, unitPrice: p.salesPrice ?? null, rawData: p },
    })),
  );
}

// --- Fakturaer ---

// Status ud fra restbeløbet: betalt, forfalden (rest og forfaldsdato passeret) eller sendt. Bogførte fakturaer kan ikke være kladder.
function invoiceStatus(invoice: BookedInvoice, now: string): string {
  if (!invoice.remainder) return "paid";
  return invoice.dueDate && invoice.dueDate < now ? "overdue" : "sent";
}

// Listen har ikke linjerne; de kræver ét kald pr. faktura. En bogført faktura ændres ikke (kun restbeløbet, som listen har),
// så linjerne hentes kun for fakturaer, der ikke er gemt før eller mangler linjer. Status og beløb opdateres ved hver sync.
async function syncInvoices(orgId: string, client: EconomicClient): Promise<{ synced: number; error?: string }> {
  const [items, existingRows] = await Promise.all([
    getAllPages<BookedInvoice>(client, "/invoices/booked", { sort: "bookedInvoiceNumber" }),
    getSyncedInvoices(orgId, SOURCE),
  ]);
  const existing = new Map(existingRows.map((row) => [row.externalId, row]));
  const now = today();

  const records: { externalId: string; data: SyncedInvoiceData }[] = [];
  const failed: string[] = [];
  for (const item of items) {
    const externalId = String(item.bookedInvoiceNumber);
    const previous = existing.get(externalId);
    let lines = previous?.lines;
    if (lines == null) {
      try {
        lines = (await fetchBookedInvoice(client, item.bookedInvoiceNumber)).lines ?? [];
      } catch (err) {
        failed.push(`${item.bookedInvoiceNumber}: ${errorText(err)}`);
        continue;
      }
    }
    records.push({
      externalId,
      data: {
        contactExternalId: String(item.customer.customerNumber),
        invoiceNumber: externalId,
        status: invoiceStatus(item, now),
        amount: item.grossAmount,
        currency: item.currency ?? "DKK",
        invoiceDate: item.date ?? null,
        dueDate: item.dueDate ?? null,
        // e-conomic oplyser ikke betalingsdatoen på fakturaen.
        paidDate: null,
        lines,
        rawData: item,
      },
    });
  }

  const synced = await upsertInvoices(orgId, SOURCE, records);
  return { synced, error: partialError("fakturaer", failed) };
}

// --- Jobbet ---

export async function syncEconomic(orgId: string): Promise<ConnectorSyncResult> {
  const result = emptyResult(orgId, CONNECTOR);
  // Forbindelsen findes kun via organisationens egne aktive brugere og kun med e-conomic slået til (getOrgEconomicConnection).
  const connection = await getOrgEconomicClient(orgId);
  if (!connection) return result;
  result.account = connection.companyName ?? "e-conomic";
  if (connection.otherAgreements > 0) {
    result.warnings.push(`Brugerne har forbundet ${connection.otherAgreements + 1} forskellige e-conomic-aftaler; kun den senest forbundne (${result.account}) synkroniseres.`);
  }

  const { client } = connection;
  await runEntity(result, "contacts", errorText, async () => ({ synced: await syncContacts(orgId, client) }));
  await runEntity(result, "products", errorText, async () => ({ synced: await syncProducts(orgId, client) }));
  await runEntity(result, "invoices", errorText, () => syncInvoices(orgId, client));
  return result;
}

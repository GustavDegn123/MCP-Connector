import { getOrgEconomicConnection } from "../../db/supabase.js";
import { decryptSecret } from "../../lib/encryption.js";
import { createEconomicClient, type EconomicClient, type EconomicPage, MAX_PAGE_SIZE } from "./auth.js";

// e-conomic REST-kald, der kan genbruges af tools og sync: typerne for API'ets objekter, organisationens klient og
// hentning af alle sider. HTTP, tokens, rate limit og fejl håndteres af auth.ts (economicRequest).

// --- e-conomic-typer (kun de felter vi bruger; booleans udelades af API'et, når de er false) ---

export interface Ref {
  self?: string;
}

export interface Customer extends Ref {
  customerNumber: number;
  name: string;
  email?: string;
  telephoneAndFaxNumber?: string;
  mobilePhone?: string;
  website?: string;
  address?: string;
  zip?: string;
  city?: string;
  country?: string;
  currency: string;
  balance?: number;
  dueAmount?: number;
  creditLimit?: number;
  vatNumber?: string;
  corporateIdentificationNumber?: string;
  ean?: string;
  barred?: boolean;
  lastUpdated?: string;
  paymentTerms: { paymentTermsNumber: number };
  vatZone: { vatZoneNumber: number };
  layout?: { layoutNumber: number };
  customerGroup?: { customerGroupNumber: number };
}

export interface PaymentTerms {
  paymentTermsNumber: number;
  name?: string;
  daysOfCredit?: number;
  paymentTermsType?: string;
}

export interface Contact {
  customerContactNumber: number;
  name?: string;
  email?: string;
  phone?: string;
}

export interface InvoiceLine {
  lineNumber?: number;
  description?: string;
  quantity?: number;
  unitNetPrice?: number;
  discountPercentage?: number;
  vatRate?: number;
  totalNetAmount?: number;
  product?: { productNumber: string };
  unit?: { name?: string };
}

export interface Invoice extends Ref {
  date: string;
  dueDate?: string;
  currency: string;
  netAmount: number;
  vatAmount?: number;
  grossAmount: number;
  remainder?: number;
  remainderInBaseCurrency?: number;
  paymentTerms?: PaymentTerms;
  customer: { customerNumber: number };
  recipient?: { name?: string; address?: string; zip?: string; city?: string; country?: string; ean?: string };
  notes?: { heading?: string; textLine1?: string; textLine2?: string };
  lines?: InvoiceLine[];
}

export interface BookedInvoice extends Invoice {
  bookedInvoiceNumber: number;
  pdf?: { download?: string };
}

export interface DraftInvoice extends Invoice {
  draftInvoiceNumber: number;
}

export interface Product extends Ref {
  productNumber: string;
  name: string;
  salesPrice?: number;
  barred?: boolean;
  unit?: { unitNumber?: number; name?: string };
}
// --- Organisationens forbindelse (til sync-jobbet) ---

export const ECONOMIC_ORG_NOT_CONNECTED = "Organisationen har ingen aktiv e-conomic-forbindelse.";

// Klient for organisationens e-conomic-aftale, eller null. Forbindelsen findes kun via organisationens egne, aktive brugere
// og kun når orgen har e-conomic slået til (getOrgEconomicConnection), så tokens aldrig hentes uden org-tjek.
export async function getOrgEconomicClient(orgId: string): Promise<{ client: EconomicClient; companyName: string | null; otherAgreements: number } | null> {
  const row = await getOrgEconomicConnection(orgId);
  if (!row) return null;
  const tokens = { appSecretToken: decryptSecret(row.appSecretToken), agreementGrantToken: decryptSecret(row.agreementGrantToken) };
  return { client: createEconomicClient(tokens), companyName: row.companyName, otherAgreements: row.otherAgreements };
}

async function requireOrgClient(orgId: string): Promise<EconomicClient> {
  const connection = await getOrgEconomicClient(orgId);
  if (!connection) throw new Error(ECONOMIC_ORG_NOT_CONNECTED);
  return connection.client;
}

export async function economicGet<T>(path: string, orgId: string, params?: Record<string, string | number | undefined>): Promise<T> {
  return (await requireOrgClient(orgId)).get<T>(path, params);
}

// Alle sider af en samling: første side med den største sidestørrelse, derefter pagination.nextPage, til der ikke er flere.
export async function getAllPages<T>(client: EconomicClient, path: string, options: { filter?: string; sort?: string } = {}): Promise<T[]> {
  const items: T[] = [];
  let page = await client.getPage<T>(path, { ...options, pagesize: MAX_PAGE_SIZE });
  for (;;) {
    items.push(...page.collection);
    if (!page.pagination.nextPage) return items;
    page = await client.get<EconomicPage<T>>(page.pagination.nextPage);
  }
}

export async function economicGetAll<T>(path: string, orgId: string, options: { filter?: string; sort?: string } = {}): Promise<T[]> {
  return getAllPages<T>(await requireOrgClient(orgId), path, options);
}

export function fetchCustomers(orgId: string): Promise<Customer[]> {
  return economicGetAll<Customer>("/customers", orgId);
}

// Bogførte fakturaer; from/to er fakturadatoer (YYYY-MM-DD, inklusive).
export function fetchInvoices(orgId: string, { from, to }: { from?: string; to?: string } = {}): Promise<BookedInvoice[]> {
  const filter = [from ? `date$gte:${from}` : "", to ? `date$lte:${to}` : ""].filter(Boolean).join("$and:");
  return economicGetAll<BookedInvoice>("/invoices/booked", orgId, { filter: filter || undefined, sort: "bookedInvoiceNumber" });
}

export function fetchProducts(orgId: string): Promise<Product[]> {
  return economicGetAll<Product>("/products", orgId);
}

// Én bogført faktura med linjer (listen har ikke linjerne).
export function fetchBookedInvoice(client: EconomicClient, bookedInvoiceNumber: number): Promise<BookedInvoice> {
  return client.get<BookedInvoice>(`/invoices/booked/${bookedInvoiceNumber}`);
}

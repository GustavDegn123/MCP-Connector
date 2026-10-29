import type { DineroClient, DineroPage } from "./auth.js";

// Dinero-kald for fakturaer, kontakter og produkter, delt af tools (tools.ts) og sync-jobbet (jobs/sync-dinero.ts).
// HTTP, token og rate limit håndteres af klienten i auth.ts; her er kun stier, parametre og typer.

// --- Dinero-typer (kun de felter vi bruger) ---

export interface InvoiceListItem {
  Number: number;
  Guid: string;
  ContactName?: string | null;
  ContactGuid?: string | null;
  Date?: string | null;
  PaymentDate?: string | null;
  Description?: string | null;
  Currency?: string | null;
  Status?: string | null;
  TotalExclVat: number;
  TotalInclVat: number;
  TotalInclVatInDkk: number;
  MailOutStatus?: string | null;
}

export interface InvoiceLine {
  ProductGuid?: string | null;
  Description?: string | null;
  Comments?: string | null;
  Quantity: number;
  Unit?: string | null;
  BaseAmountValue: number;
  Discount: number;
  TotalAmount: number;
  TotalAmountInclVat: number;
  AccountNumber: number;
  AccountName?: string | null;
  LineType?: string | null;
}

export interface Invoice {
  Guid: string;
  Number: number;
  Status?: string | null;
  PaymentStatus?: string | null;
  ContactGuid?: string | null;
  ContactName?: string | null;
  Date?: string | null;
  PaymentDate?: string | null;
  PaymentConditionNumberOfDays: number;
  PaymentConditionType?: string | null;
  Currency?: string | null;
  Description?: string | null;
  Comment?: string | null;
  Address?: string | null;
  TotalExclVat: number;
  TotalVat: number;
  TotalInclVat: number;
  MailOutStatus?: string | null;
  ProductLines: InvoiceLine[];
}

export interface Contact {
  ContactGuid: string;
  Name: string;
  IsPerson?: boolean;
  Street?: string | null;
  ZipCode?: string | null;
  City?: string | null;
  CountryKey?: string;
  Phone?: string | null;
  Email?: string | null;
  Webpage?: string | null;
  AttPerson?: string | null;
  VatNumber?: string | null;
  EanNumber?: string | null;
  PaymentConditionType?: string | null;
  PaymentConditionNumberOfDays?: number | null;
  CompanyStatus?: string | null;
  CreatedAt?: string | null;
  UpdatedAt?: string | null;
}

export interface Product {
  ProductGuid: string;
  Name?: string | null;
  ProductNumber?: string | null;
  BaseAmountValue: number;
  BaseAmountValueInclVat?: number;
  Unit: string;
  AccountNumber: number;
  Comment?: string | null;
}

// --- Felter: Dinero returnerer kun de felter, der beds om ---

export const INVOICE_LIST_FIELDS =
  "Number,Guid,ContactName,ContactGuid,Date,PaymentDate,Description,Currency,Status,TotalExclVat,TotalInclVat,TotalInclVatInDkk,MailOutStatus";
export const CONTACT_LIST_FIELDS = "ContactGuid,Name,IsPerson,Email,Phone,City,VatNumber";
export const CONTACT_FULL_FIELDS =
  "ContactGuid,Name,IsPerson,Street,ZipCode,City,CountryKey,Phone,Email,Webpage,AttPerson,VatNumber,EanNumber,PaymentConditionType,PaymentConditionNumberOfDays,CompanyStatus,CreatedAt,UpdatedAt";
export const PRODUCT_FIELDS = "ProductGuid,Name,ProductNumber,BaseAmountValue,BaseAmountValueInclVat,Unit,AccountNumber,Comment";

interface PageParams {
  page: number;
  pageSize: number;
}

// --- Fakturaer ---

export function fetchInvoicePage(
  client: DineroClient,
  params: PageParams & { statusFilter?: string; freeTextSearch?: string; queryFilter?: string; startDate?: string; endDate?: string },
): Promise<DineroPage<InvoiceListItem>> {
  return client.get("/invoices", { fields: INVOICE_LIST_FIELDS, ...params });
}

export function fetchInvoice(client: DineroClient, guid: string): Promise<Invoice> {
  return client.get(`/invoices/${guid}`);
}

export function createInvoiceDraft(client: DineroClient, body: unknown): Promise<{ Guid: string }> {
  return client.post("/invoices", body);
}

// --- Kontakter ---

export function fetchContactPage(client: DineroClient, params: PageParams & { fields?: string; queryFilter?: string }): Promise<DineroPage<Contact>> {
  return client.get("/contacts", { fields: CONTACT_LIST_FIELDS, ...params });
}

export function fetchContact(client: DineroClient, guid: string): Promise<Contact> {
  return client.get(`/contacts/${guid}`);
}

export function createContactRecord(client: DineroClient, body: unknown): Promise<{ ContactGuid: string }> {
  return client.post("/contacts", body);
}

// --- Produkter ---

export function fetchProductPage(client: DineroClient, params: PageParams & { freeTextSearch?: string }): Promise<DineroPage<Product>> {
  return client.get("/products", { fields: PRODUCT_FIELDS, ...params });
}

export function fetchProduct(client: DineroClient, guid: string): Promise<Product> {
  return client.get(`/products/${guid}`);
}

// --- Alle sider: til sync-jobbet. Dinero tillader op til 1000 pr. side; siderne hentes én ad gangen (rate limit i auth.ts). ---

export const SYNC_PAGE_SIZE = 1000;

export async function fetchAllPages<T>(fetchPage: (params: PageParams) => Promise<DineroPage<T>>): Promise<T[]> {
  const items: T[] = [];
  for (let page = 0; ; page++) {
    const result = await fetchPage({ page, pageSize: SYNC_PAGE_SIZE });
    const collection = result.Collection ?? [];
    items.push(...collection);
    // Pagination.Result er antallet efter filter; færre end en hel side betyder sidste side.
    if (collection.length < SYNC_PAGE_SIZE || items.length >= result.Pagination.Result) return items;
  }
}

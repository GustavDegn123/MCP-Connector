import * as z from "zod/v4";
import { DEFAULT_TIME_ZONE } from "../../lib/format.js";
import { type EconomicClient, MAX_PAGE_SIZE, withEconomicClient } from "./auth.js";
import { daysOverdue } from "./overview.js";
import { warnOnFailure } from "../../lib/log.js";

// Samlet kundeprofil: kontaktinfo, fakturahistorik, betalingsstatus og en kort vurdering.
// e-conomic har ingen betalingsdato på fakturaer, så betalingstid beregnes ikke; ubetalte vises med dage over forfald.

export const customerSummarySchema = z.object({
  customerNumber: z.number().int().min(1).describe("Kundenummer i e-conomic"),
});

// Over så mange dage over forfald er en forfalden faktura ikke længere "lidt forsinket".
const LONG_OVERDUE_DAYS = 30;
// Sikkerhedsgrænse for bogførte fakturaer pr. kunde (10 sider à 1000).
const MAX_INVOICE_PAGES = 10;

export interface Customer {
  customerNumber: number;
  name: string;
  email?: string;
  telephoneAndFaxNumber?: string;
  mobilePhone?: string;
  address?: string;
  zip?: string;
  city?: string;
  barred?: boolean;
  paymentTerms: { paymentTermsNumber: number };
}

interface BookedInvoice {
  bookedInvoiceNumber: number;
  date: string;
  dueDate?: string;
  grossAmount: number;
  grossAmountInBaseCurrency?: number;
  remainder?: number;
  remainderInBaseCurrency?: number;
  customer: { customerNumber: number };
}

export const formatDkk = (value: number) =>
  new Intl.NumberFormat("da-DK", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value);

const dateFormat = new Intl.DateTimeFormat("da-DK", { dateStyle: "long", timeZone: DEFAULT_TIME_ZONE });
// e-conomic-datoer er YYYY-MM-DD uden tid; kl. 12 holder dem på samme dag i alle tidszoner.
export const formatEconomicDate = (date: string) => dateFormat.format(new Date(`${date}T12:00:00`));

// Beløb i grundvaluta, så fakturaer i fremmed valuta kan lægges sammen.
const gross = (i: BookedInvoice) => i.grossAmountInBaseCurrency ?? i.grossAmount;
const remainder = (i: BookedInvoice) => i.remainderInBaseCurrency ?? i.remainder ?? 0;

// Alle bogførte fakturaer for kunden; e-conomic giver højst 1000 pr. side.
async function allBookedInvoices(client: EconomicClient, customerNumber: number): Promise<BookedInvoice[]> {
  const filter = `customer.customerNumber$eq:${customerNumber}`;
  const invoices: BookedInvoice[] = [];
  for (let skippages = 0; skippages < MAX_INVOICE_PAGES; skippages++) {
    const page = await client.getPage<BookedInvoice>("/invoices/booked", { pagesize: MAX_PAGE_SIZE, skippages, filter, sort: "date" });
    invoices.push(...page.collection);
    if (invoices.length >= page.pagination.results || page.collection.length < MAX_PAGE_SIZE) break;
  }
  return invoices;
}

function assessment(unpaidCount: number, overdueCount: number, overdueSum: number, oldestDays: number): string {
  if (overdueCount === 0) {
    return unpaidCount === 0
      ? "God betaler. Ingen udestående."
      : `I orden. ${unpaidCount} ${unpaidCount === 1 ? "faktura afventer" : "fakturaer afventer"} betaling inden for frist.`;
  }
  if (overdueCount <= 2 && oldestDays <= LONG_OVERDUE_DAYS) {
    return `Bemærk: ${overdueCount} ${overdueCount === 1 ? "faktura er" : "fakturaer er"} ${oldestDays} dage over forfald.`;
  }
  return `Opmærksomhed påkrævet. ${formatDkk(overdueSum)} DKK er forfalden, ældste er ${oldestDays} dage gammel.`;
}

export interface CustomerSummary {
  customer: Customer;
  paymentTermsName?: string;
  invoiceCount: number;
  creditNoteCount: number;
  totalInvoiced: number;
  paidCount: number;
  unpaidCount: number;
  unpaidSum: number;
  overdueCount: number;
  overdueSum: number;
  oldestDue?: string;
  oldestDays: number;
  firstInvoiceDate?: string;
  latestInvoice?: { date: string; amount: number };
  // undefined for kunder uden fakturaer.
  assessment?: string;
}

// Henter og beregner kundeprofilen; bruges af customer_summary og search_everywhere.
export async function loadCustomerSummary(client: EconomicClient, customerNumber: number): Promise<CustomerSummary> {
  const customerRequest = client.get<Customer>(`/customers/${customerNumber}`);
  // Betalingsbetingelsens navn er en separat ressource; profilen vises også, hvis opslaget fejler.
  const termsRequest = warnOnFailure(
    customerRequest.then((c) => client.get<{ name?: string }>(`/payment-terms/${c.paymentTerms.paymentTermsNumber}`)),
    "e-conomic: betalingsbetingelsen kunne ikke hentes",
    undefined,
  );
  const [customer, terms, invoices, overduePage] = await Promise.all([
    customerRequest,
    termsRequest,
    allBookedInvoices(client, customerNumber),
    client.getPage<BookedInvoice>("/invoices/overdue", {
      pagesize: MAX_PAGE_SIZE,
      filter: `customer.customerNumber$eq:${customerNumber}`,
      sort: "date",
    }),
  ]);

  // Kreditnotaer (negativt beløb) trækkes fra det fakturerede, men tælles ikke som fakturaer.
  const regular = invoices.filter((i) => i.grossAmount >= 0);
  const unpaid = regular.filter((i) => remainder(i) > 0);
  const unpaidSum = unpaid.reduce((sum, i) => sum + remainder(i), 0);

  // Filtreres også her, så kun kundens egne, faktisk ubetalte fakturaer tælles.
  const overdue = overduePage.collection.filter((i) => i.customer.customerNumber === customerNumber && remainder(i) > 0 && i.dueDate);
  const overdueSum = overdue.reduce((sum, i) => sum + remainder(i), 0);
  const oldestDue = overdue.map((i) => i.dueDate!).sort()[0];
  const oldestDays = oldestDue ? daysOverdue(oldestDue) : 0;
  const byDate = [...invoices].sort((a, b) => a.date.localeCompare(b.date));
  const latest = byDate.at(-1);

  return {
    customer,
    paymentTermsName: terms?.name,
    invoiceCount: regular.length,
    creditNoteCount: invoices.length - regular.length,
    totalInvoiced: invoices.reduce((sum, i) => sum + gross(i), 0),
    paidCount: regular.filter((i) => remainder(i) === 0).length,
    unpaidCount: unpaid.length,
    unpaidSum,
    overdueCount: overdue.length,
    overdueSum,
    oldestDue,
    oldestDays,
    firstInvoiceDate: byDate[0]?.date,
    latestInvoice: latest && { date: latest.date, amount: gross(latest) },
    assessment: invoices.length ? assessment(unpaid.length, overdue.length, overdueSum, oldestDays) : undefined,
  };
}

export function formatCustomerSummary(s: CustomerSummary): string {
  const { customer } = s;
  const phone = customer.telephoneAndFaxNumber || customer.mobilePhone;
  const address = [customer.address, [customer.zip, customer.city].filter(Boolean).join(" ")].filter(Boolean).join(", ");
  const lines = [
    `Kunde: ${customer.name} (#${customer.customerNumber})${customer.barred ? " – spærret i e-conomic" : ""}`,
    `Email: ${customer.email || "–"} | Tlf: ${phone || "–"}`,
    `Adresse: ${address || "–"}`,
    `Betalingsbetingelser: ${s.paymentTermsName || `nr. ${customer.paymentTerms.paymentTermsNumber}`}`,
  ];

  if (!s.firstInvoiceDate || !s.latestInvoice) {
    lines.push("", "Ny kunde, ingen faktureringshistorik endnu.");
    return lines.join("\n");
  }

  lines.push(
    "",
    "Historik:",
    "",
    `Kunde siden: ${formatEconomicDate(s.firstInvoiceDate)} (første faktura)`,
    `Seneste faktura: ${formatEconomicDate(s.latestInvoice.date)}`,
    `Fakturaer i alt: ${s.invoiceCount}${s.creditNoteCount ? ` (+ ${s.creditNoteCount} ${s.creditNoteCount === 1 ? "kreditnota" : "kreditnotaer"})` : ""}`,
    `Samlet faktureret: ${formatDkk(s.totalInvoiced)} DKK`,
    "",
    "Betalingsstatus:",
    "",
    `Betalte fakturaer: ${s.paidCount}`,
    `Ubetalte: ${s.unpaidCount} (${formatDkk(s.unpaidSum)} DKK)`,
    `Forfaldne: ${s.overdueCount} (${formatDkk(s.overdueSum)} DKK)`,
  );
  if (s.oldestDue) lines.push(`Ældste forfaldne: ${formatEconomicDate(s.oldestDue)} (${s.oldestDays} dage over forfald)`);
  lines.push("", `Vurdering: ${s.assessment}`);
  return lines.join("\n");
}

export async function customerSummary(userId: string, { customerNumber }: z.output<typeof customerSummarySchema>): Promise<string> {
  return withEconomicClient(userId, async (client) => formatCustomerSummary(await loadCustomerSummary(client, customerNumber)));
}

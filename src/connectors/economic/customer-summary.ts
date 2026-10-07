import * as z from "zod/v4";
import { DEFAULT_TIME_ZONE } from "../../lib/format.js";
import { type EconomicClient, MAX_PAGE_SIZE, withEconomicClient } from "./auth.js";
import { daysOverdue } from "./overview.js";

// Samlet kundeprofil: kontaktinfo, fakturahistorik, betalingsstatus og en kort vurdering.
// e-conomic har ingen betalingsdato på fakturaer, så betalingstid beregnes ikke; ubetalte vises med dage over forfald.

export const customerSummarySchema = z.object({
  customerNumber: z.number().int().min(1).describe("Kundenummer i e-conomic"),
});

// Over så mange dage over forfald er en forfalden faktura ikke længere "lidt forsinket".
const LONG_OVERDUE_DAYS = 30;
// Sikkerhedsgrænse for bogførte fakturaer pr. kunde (10 sider à 1000).
const MAX_INVOICE_PAGES = 10;

interface Customer {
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

const amount = (value: number) =>
  new Intl.NumberFormat("da-DK", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value);

const dateFormat = new Intl.DateTimeFormat("da-DK", { dateStyle: "long", timeZone: DEFAULT_TIME_ZONE });
const longDate = (date: string) => dateFormat.format(new Date(`${date}T12:00:00`));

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
  return `Opmærksomhed påkrævet. ${amount(overdueSum)} DKK er forfalden, ældste er ${oldestDays} dage gammel.`;
}

export async function customerSummary(userId: string, { customerNumber }: z.output<typeof customerSummarySchema>): Promise<string> {
  return withEconomicClient(userId, async (client) => {
    const customerRequest = client.get<Customer>(`/customers/${customerNumber}`);
    // Betalingsbetingelsens navn er en separat ressource; profilen vises også, hvis opslaget fejler.
    const termsRequest = customerRequest
      .then((c) => client.get<{ name?: string }>(`/payment-terms/${c.paymentTerms.paymentTermsNumber}`))
      .catch(() => undefined);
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

    const phone = customer.telephoneAndFaxNumber || customer.mobilePhone;
    const address = [customer.address, [customer.zip, customer.city].filter(Boolean).join(" ")].filter(Boolean).join(", ");
    const lines = [
      `Kunde: ${customer.name} (#${customer.customerNumber})${customer.barred ? " – spærret i e-conomic" : ""}`,
      `Email: ${customer.email || "–"} | Tlf: ${phone || "–"}`,
      `Adresse: ${address || "–"}`,
      `Betalingsbetingelser: ${terms?.name || `nr. ${customer.paymentTerms.paymentTermsNumber}`}`,
    ];

    if (invoices.length === 0) {
      lines.push("", "Ny kunde, ingen faktureringshistorik endnu.");
      return lines.join("\n");
    }

    // Kreditnotaer (negativt beløb) trækkes fra det fakturerede, men tælles ikke som fakturaer.
    const regular = invoices.filter((i) => i.grossAmount >= 0);
    const creditNotes = invoices.length - regular.length;
    const totalInvoiced = invoices.reduce((sum, i) => sum + gross(i), 0);
    const paid = regular.filter((i) => remainder(i) === 0);
    const unpaid = regular.filter((i) => remainder(i) > 0);
    const unpaidSum = unpaid.reduce((sum, i) => sum + remainder(i), 0);

    // Filtreres også her, så kun kundens egne, faktisk ubetalte fakturaer tælles.
    const overdue = overduePage.collection.filter((i) => i.customer.customerNumber === customerNumber && remainder(i) > 0 && i.dueDate);
    const overdueSum = overdue.reduce((sum, i) => sum + remainder(i), 0);
    const oldestDue = overdue.map((i) => i.dueDate!).sort()[0];
    const oldestDays = oldestDue ? daysOverdue(oldestDue) : 0;

    const dates = invoices.map((i) => i.date).sort();
    lines.push(
      "",
      "Historik:",
      "",
      `Kunde siden: ${longDate(dates[0]!)} (første faktura)`,
      `Seneste faktura: ${longDate(dates.at(-1)!)}`,
      `Fakturaer i alt: ${regular.length}${creditNotes ? ` (+ ${creditNotes} ${creditNotes === 1 ? "kreditnota" : "kreditnotaer"})` : ""}`,
      `Samlet faktureret: ${amount(totalInvoiced)} DKK`,
      "",
      "Betalingsstatus:",
      "",
      `Betalte fakturaer: ${paid.length}`,
      `Ubetalte: ${unpaid.length} (${amount(unpaidSum)} DKK)`,
      `Forfaldne: ${overdue.length} (${amount(overdueSum)} DKK)`,
    );
    if (oldestDue) lines.push(`Ældste forfaldne: ${longDate(oldestDue)} (${oldestDays} dage over forfald)`);
    lines.push("", `Vurdering: ${assessment(unpaid.length, overdue.length, overdueSum, oldestDays)}`);
    return lines.join("\n");
  });
}

import * as z from "zod/v4";
import type { ConnectorTool, ToolSpec } from "../../tools/types.js";
import { DEFAULT_TIME_ZONE } from "../../lib/format.js";
import { personalConnectorBlocked } from "../../db/users.js";
import { customerSummary, customerSummarySchema } from "./customer-summary.js";
import { sendPaymentReminder, sendPaymentReminderSchema } from "./reminder.js";
import {
  DEFAULT_PAGE_SIZE,
  type EconomicClient,
  type EconomicPage,
  escapeFilterValue,
  getEconomicTokens,
  createEconomicClient,
  MAX_PAGE_SIZE,
  withEconomicClient,
} from "./auth.js";

const pageFields = {
  pagesize: z.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE).describe(`Antal pr. side (max ${MAX_PAGE_SIZE})`),
  skippages: z.number().int().min(0).default(0).describe("Antal sider der springes over (0 = første side)"),
};

const searchField = z.string().trim().min(1).max(200).optional();

export const listCustomersSchema = z.object({
  search: searchField.describe("Søg i kundenavn (delvist match, ikke versalfølsomt)"),
  ...pageFields,
});

export const getCustomerSchema = z.object({
  customerNumber: z.number().int().min(1).describe("Kundenummer i e-conomic"),
});

export const listInvoicesSchema = z.object({ ...pageFields });

export const listBookedInvoicesSchema = z.object({
  search: searchField.describe("Fakturanummer (eksakt) eller kundenavn (delvist match)"),
  ...pageFields,
});

export const getInvoiceSchema = z.object({
  invoiceNumber: z.number().int().min(1).describe("Bogført fakturanummer (bookedInvoiceNumber)"),
});

export const listProductsSchema = z.object({
  search: searchField.describe("Søg i produktnavn (delvist match, ikke versalfølsomt)"),
  ...pageFields,
});

export const createDraftInvoiceSchema = z.object({
  customerNumber: z.number().int().min(1).describe("Kundenummer; valuta, betalingsbetingelser og moms tages fra kunden"),
  lines: z
    .array(
      z.object({
        productNumber: z.string().trim().min(1).max(25).optional().describe("Varenummer i e-conomic (valgfrit)"),
        description: z.string().trim().min(1).max(2500).describe("Linjetekst"),
        quantity: z.number().positive().describe("Antal"),
        unitNetPrice: z.number().describe("Stykpris ekskl. moms i kundens valuta"),
      }),
    )
    .min(1)
    .max(100)
    .describe("Fakturalinjer"),
});

export const bookInvoiceSchema = z.object({
  draftInvoiceNumber: z.number().int().min(1).describe("Nummeret på fakturakladden der skal bogføres"),
});

// --- e-conomic-typer (kun de felter vi bruger; booleans udelades af API'et, når de er false) ---

interface Ref {
  self?: string;
}

interface Customer extends Ref {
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

interface PaymentTerms {
  paymentTermsNumber: number;
  name?: string;
  daysOfCredit?: number;
  paymentTermsType?: string;
}

interface Contact {
  customerContactNumber: number;
  name?: string;
  email?: string;
  phone?: string;
}

interface InvoiceLine {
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

interface Invoice extends Ref {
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

interface BookedInvoice extends Invoice {
  bookedInvoiceNumber: number;
  pdf?: { download?: string };
}

interface DraftInvoice extends Invoice {
  draftInvoiceNumber: number;
}

interface Product extends Ref {
  productNumber: string;
  name: string;
  salesPrice?: number;
  barred?: boolean;
}

// --- Formatering ---

function json(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

// Gør det tydeligt for AI'en, om der er flere sider, og hvordan den næste hentes.
function paged<T>(page: EconomicPage<T>, items: unknown[]) {
  const { results, skipPages, pageSize, nextPage } = page.pagination;
  return {
    total: results,
    page: skipPages,
    pageSize,
    nextSkippages: nextPage ? skipPages + 1 : undefined,
    items,
  };
}

function today(): string {
  // sv-SE giver ISO-formatet YYYY-MM-DD.
  return new Intl.DateTimeFormat("sv-SE", { timeZone: DEFAULT_TIME_ZONE }).format(new Date());
}

function invoiceSummary(invoice: BookedInvoice) {
  return {
    bookedInvoiceNumber: invoice.bookedInvoiceNumber,
    date: invoice.date,
    dueDate: invoice.dueDate,
    currency: invoice.currency,
    remainder: invoice.remainder,
    remainderInBaseCurrency: invoice.remainderInBaseCurrency,
    customer: { customerNumber: invoice.customer.customerNumber, name: invoice.recipient?.name },
  };
}

function formatLines(lines: InvoiceLine[] | undefined) {
  return (lines ?? []).map((line) => ({
    lineNumber: line.lineNumber,
    productNumber: line.product?.productNumber,
    description: line.description,
    quantity: line.quantity,
    unit: line.unit?.name,
    unitNetPrice: line.unitNetPrice,
    discountPercentage: line.discountPercentage || undefined,
    totalNetAmount: line.totalNetAmount,
  }));
}

// --- e-conomic-kald: tager brugerens id; tokens slås op i economic_connections ---

export async function listCustomers(userId: string, { search, pagesize, skippages }: z.output<typeof listCustomersSchema>): Promise<string> {
  return withEconomicClient(userId, async (client) => {
    const filter = search ? `name$like:*${escapeFilterValue(search)}*` : undefined;
    const page = await client.getPage<Customer>("/customers", { pagesize, skippages, filter });
    return json(
      paged(
        page,
        page.collection.map((c) => ({
          customerNumber: c.customerNumber,
          name: c.name,
          email: c.email,
          phone: c.telephoneAndFaxNumber ?? c.mobilePhone,
          balance: c.balance,
          currency: c.currency,
          barred: c.barred === true || undefined,
          self: c.self,
        })),
      ),
    );
  });
}

export async function getCustomer(userId: string, { customerNumber }: z.output<typeof getCustomerSchema>): Promise<string> {
  return withEconomicClient(userId, async (client) => {
    const customer = await client.get<Customer>(`/customers/${customerNumber}`);
    // Betalingsbetingelsens navn og kontaktpersoner er separate ressourcer; kunden vises også, hvis de fejler.
    const [terms, contacts] = await Promise.all([
      client.get<PaymentTerms>(`/payment-terms/${customer.paymentTerms.paymentTermsNumber}`).catch(() => undefined),
      client.getPage<Contact>(`/customers/${customerNumber}/contacts`, { pagesize: 50 }).catch(() => undefined),
    ]);
    return json({
      customerNumber: customer.customerNumber,
      name: customer.name,
      email: customer.email,
      phone: customer.telephoneAndFaxNumber,
      mobilePhone: customer.mobilePhone,
      website: customer.website,
      address: { street: customer.address, zip: customer.zip, city: customer.city, country: customer.country },
      currency: customer.currency,
      balance: customer.balance,
      dueAmount: customer.dueAmount,
      creditLimit: customer.creditLimit,
      vatNumber: customer.vatNumber,
      cvr: customer.corporateIdentificationNumber,
      ean: customer.ean,
      paymentTerms: {
        paymentTermsNumber: customer.paymentTerms.paymentTermsNumber,
        name: terms?.name,
        daysOfCredit: terms?.daysOfCredit,
        type: terms?.paymentTermsType,
      },
      customerGroupNumber: customer.customerGroup?.customerGroupNumber,
      barred: customer.barred === true,
      lastUpdated: customer.lastUpdated,
      contacts: contacts?.collection.map((c) => ({ name: c.name, email: c.email, phone: c.phone })),
      self: customer.self,
    });
  });
}

export async function listOverdueInvoices(userId: string, { pagesize, skippages }: z.output<typeof listInvoicesSchema>): Promise<string> {
  return withEconomicClient(userId, async (client) => {
    const page = await client.getPage<BookedInvoice>("/invoices/overdue", { pagesize, skippages, sort: "date" });
    const totalRemainder = page.collection.reduce((sum, i) => sum + (i.remainderInBaseCurrency ?? 0), 0);
    return json({
      ...paged(page, page.collection.map(invoiceSummary)),
      remainderInBaseCurrencyOnThisPage: Math.round(totalRemainder * 100) / 100,
    });
  });
}

export async function listUnpaidInvoices(userId: string, { pagesize, skippages }: z.output<typeof listInvoicesSchema>): Promise<string> {
  return withEconomicClient(userId, async (client) => {
    const page = await client.getPage<BookedInvoice>("/invoices/unpaid", { pagesize, skippages, sort: "date" });
    return json(paged(page, page.collection.map(invoiceSummary)));
  });
}

export async function listBookedInvoices(
  userId: string,
  { search, pagesize, skippages }: z.output<typeof listBookedInvoicesSchema>,
): Promise<string> {
  return withEconomicClient(userId, async (client) => {
    // Rene tal søges som fakturanummer; alt andet som kundenavn (fakturaens modtager).
    const filter = !search
      ? undefined
      : /^\d+$/.test(search)
        ? `bookedInvoiceNumber$eq:${search}`
        : `recipient.name$like:*${escapeFilterValue(search)}*`;
    const page = await client.getPage<BookedInvoice>("/invoices/booked", { pagesize, skippages, filter, sort: "-bookedInvoiceNumber" });
    return json(
      paged(
        page,
        page.collection.map((i) => ({
          bookedInvoiceNumber: i.bookedInvoiceNumber,
          date: i.date,
          dueDate: i.dueDate,
          currency: i.currency,
          netAmount: i.netAmount,
          grossAmount: i.grossAmount,
          remainder: i.remainder,
          customer: { customerNumber: i.customer.customerNumber, name: i.recipient?.name },
        })),
      ),
    );
  });
}

export async function getInvoice(userId: string, { invoiceNumber }: z.output<typeof getInvoiceSchema>): Promise<string> {
  return withEconomicClient(userId, async (client) => {
    const invoice = await client.get<BookedInvoice>(`/invoices/booked/${invoiceNumber}`);
    return json({
      bookedInvoiceNumber: invoice.bookedInvoiceNumber,
      date: invoice.date,
      dueDate: invoice.dueDate,
      currency: invoice.currency,
      netAmount: invoice.netAmount,
      vatAmount: invoice.vatAmount,
      grossAmount: invoice.grossAmount,
      remainder: invoice.remainder,
      paid: invoice.remainder === 0,
      customer: {
        customerNumber: invoice.customer.customerNumber,
        name: invoice.recipient?.name,
        address: invoice.recipient?.address,
        zip: invoice.recipient?.zip,
        city: invoice.recipient?.city,
        country: invoice.recipient?.country,
        ean: invoice.recipient?.ean,
      },
      paymentTerms: invoice.paymentTerms && {
        name: invoice.paymentTerms.name,
        daysOfCredit: invoice.paymentTerms.daysOfCredit,
        type: invoice.paymentTerms.paymentTermsType,
      },
      notes: invoice.notes,
      lines: formatLines(invoice.lines),
      // Linket kræver e-conomic-tokens; det kan ikke åbnes direkte i en browser.
      pdf: invoice.pdf?.download,
      self: invoice.self,
    });
  });
}

export async function listProducts(userId: string, { search, pagesize, skippages }: z.output<typeof listProductsSchema>): Promise<string> {
  return withEconomicClient(userId, async (client) => {
    const filter = search ? `name$like:*${escapeFilterValue(search)}*` : undefined;
    const page = await client.getPage<Product>("/products", { pagesize, skippages, filter });
    return json(
      paged(
        page,
        page.collection.map((p) => ({
          productNumber: p.productNumber,
          name: p.name,
          salesPrice: p.salesPrice,
          barred: p.barred === true,
        })),
      ),
    );
  });
}

// Layout er påkrævet på en kladde; kunder uden eget layout får aftalens første.
async function invoiceLayout(client: EconomicClient, customer: Customer): Promise<number> {
  if (customer.layout) return customer.layout.layoutNumber;
  const layouts = await client.getPage<{ layoutNumber: number }>("/layouts", { pagesize: 1 });
  const first = layouts.collection[0];
  if (!first) throw new Error("e-conomic-aftalen har ingen fakturalayouts.");
  return first.layoutNumber;
}

export async function createDraftInvoice(
  userId: string,
  { customerNumber, lines }: z.output<typeof createDraftInvoiceSchema>,
): Promise<string> {
  return withEconomicClient(userId, async (client) => {
    const customer = await client.get<Customer>(`/customers/${customerNumber}`);
    if (customer.barred) throw new Error(`Kunde ${customerNumber} (${customer.name}) er spærret i e-conomic.`);

    const draft = await client.post<DraftInvoice>("/invoices/drafts", {
      date: today(),
      currency: customer.currency,
      customer: { customerNumber },
      paymentTerms: { paymentTermsNumber: customer.paymentTerms.paymentTermsNumber },
      layout: { layoutNumber: await invoiceLayout(client, customer) },
      recipient: {
        name: customer.name,
        address: customer.address,
        zip: customer.zip,
        city: customer.city,
        country: customer.country,
        ean: customer.ean,
        vatZone: { vatZoneNumber: customer.vatZone.vatZoneNumber },
      },
      lines: lines.map((line, index) => ({
        lineNumber: index + 1,
        description: line.description,
        quantity: line.quantity,
        unitNetPrice: line.unitNetPrice,
        product: line.productNumber ? { productNumber: line.productNumber } : undefined,
      })),
    });
    return json({
      message: `Fakturakladde ${draft.draftInvoiceNumber} er oprettet til ${customer.name}. Den er ikke bogført endnu.`,
      draftInvoiceNumber: draft.draftInvoiceNumber,
      customer: { customerNumber, name: customer.name },
      date: draft.date,
      dueDate: draft.dueDate,
      currency: draft.currency,
      netAmount: draft.netAmount,
      vatAmount: draft.vatAmount,
      grossAmount: draft.grossAmount,
    });
  });
}

export async function bookInvoice(userId: string, { draftInvoiceNumber }: z.output<typeof bookInvoiceSchema>): Promise<string> {
  return withEconomicClient(userId, async (client) => {
    // Hentes først, så en forkert kladde giver en klar 404, før der bogføres.
    const draft = await client.get<DraftInvoice>(`/invoices/drafts/${draftInvoiceNumber}`);
    const booked = await client.post<BookedInvoice>("/invoices/booked", {
      draftInvoice: { draftInvoiceNumber: draft.draftInvoiceNumber },
    });
    return json({
      message: `Kladde ${draftInvoiceNumber} er bogført som faktura ${booked.bookedInvoiceNumber}.`,
      bookedInvoiceNumber: booked.bookedInvoiceNumber,
      customer: { customerNumber: booked.customer.customerNumber, name: booked.recipient?.name },
      date: booked.date,
      dueDate: booked.dueDate,
      currency: booked.currency,
      grossAmount: booked.grossAmount,
      pdf: booked.pdf?.download,
    });
  });
}

// --- Til bekræftelsesboksen i chatten; undefined hvis e-conomic ikke er forbundet eller opslaget fejler ---

export async function economicCustomerName(userId: string, customerNumber: number): Promise<string | undefined> {
  try {
    if (await personalConnectorBlocked(userId, "economic")) return undefined;
    const tokens = await getEconomicTokens(userId);
    if (!tokens) return undefined;
    return (await createEconomicClient(tokens).get<Customer>(`/customers/${customerNumber}`)).name;
  } catch {
    return undefined;
  }
}

export async function economicDraftSummary(
  userId: string,
  draftInvoiceNumber: number,
): Promise<{ customer?: string; date: string; currency: string; grossAmount: number } | undefined> {
  try {
    if (await personalConnectorBlocked(userId, "economic")) return undefined;
    const tokens = await getEconomicTokens(userId);
    if (!tokens) return undefined;
    const draft = await createEconomicClient(tokens).get<DraftInvoice>(`/invoices/drafts/${draftInvoiceNumber}`);
    return { customer: draft.recipient?.name, date: draft.date, currency: draft.currency, grossAmount: draft.grossAmount };
  } catch {
    return undefined;
  }
}

// e-conomic er en personlig connector: kræver at brugerens organisation har slået den til.
function defineEconomicTool<S extends z.ZodObject>(tool: ToolSpec<S, string>): ConnectorTool {
  return {
    ...tool,
    run: async (ctx, input) => {
      const args = tool.schema.parse(input);
      const blocked = await personalConnectorBlocked(ctx.userId, "economic");
      if (blocked) throw new Error(blocked);
      return tool.run(ctx.userId, args);
    },
  };
}

export const economicTools: ConnectorTool[] = [
  defineEconomicTool({
    name: "list_customers",
    description: "Viser kunder i e-conomic med kundenummer, kontaktinfo og saldo. Kan søge på kundenavn.",
    schema: listCustomersSchema,
    annotations: { readOnlyHint: true },
    run: listCustomers,
  }),
  defineEconomicTool({
    name: "get_customer",
    description: "Henter alle oplysninger om én e-conomic-kunde: kontaktinfo, kontaktpersoner, adresse, saldo og betalingsbetingelser",
    schema: getCustomerSchema,
    annotations: { readOnlyHint: true },
    run: getCustomer,
  }),
  defineEconomicTool({
    name: "customer_summary",
    description:
      "Giver en samlet oversigt over en kunde: kontaktinfo, alle fakturaer, betalingsadfærd og udestående. Brug dette når brugeren spørger 'fortæl mig om [kunde]' eller vil vide mere om en kundes historik.",
    schema: customerSummarySchema,
    annotations: { readOnlyHint: true },
    run: customerSummary,
  }),
  defineEconomicTool({
    name: "list_overdue_invoices",
    description:
      "Viser forfaldne, ubetalte fakturaer i e-conomic (restbeløb og forfaldsdato pr. kunde). Brug den, når brugeren spørger, hvem der skylder penge.",
    schema: listInvoicesSchema,
    annotations: { readOnlyHint: true },
    run: listOverdueInvoices,
  }),
  defineEconomicTool({
    name: "list_unpaid_invoices",
    description: "Viser alle ubetalte fakturaer i e-conomic, også dem der endnu ikke er forfaldne",
    schema: listInvoicesSchema,
    annotations: { readOnlyHint: true },
    run: listUnpaidInvoices,
  }),
  defineEconomicTool({
    name: "list_booked_invoices",
    description: "Viser bogførte fakturaer i e-conomic, nyeste først. Kan søge på fakturanummer eller kundenavn.",
    schema: listBookedInvoicesSchema,
    annotations: { readOnlyHint: true },
    run: listBookedInvoices,
  }),
  defineEconomicTool({
    name: "get_invoice",
    description: "Henter én bogført e-conomic-faktura med linjer (varer, antal, pris), beløb, betalingsbetingelser og PDF-link",
    schema: getInvoiceSchema,
    annotations: { readOnlyHint: true },
    run: getInvoice,
  }),
  defineEconomicTool({
    name: "list_products",
    description: "Viser varer i e-conomic med varenummer og salgspris. Kan søge på varenavn.",
    schema: listProductsSchema,
    annotations: { readOnlyHint: true },
    run: listProducts,
  }),
  defineEconomicTool({
    name: "create_draft_invoice",
    auditAction: "invoice.create",
    description:
      "Opretter en fakturakladde i e-conomic til en kunde. Valuta, betalingsbetingelser og moms tages fra kunden; dato er i dag. Kladden bogføres ikke.",
    schema: createDraftInvoiceSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    run: createDraftInvoice,
  }),
  defineEconomicTool({
    name: "book_invoice",
    auditAction: "invoice.book",
    description: "Bogfører en fakturakladde i e-conomic, så den bliver en endelig faktura. Kan ikke fortrydes.",
    schema: bookInvoiceSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    run: bookInvoice,
  }),
  // Kører selv opslag og afsendelse (kræver ctx til Outlook-tokenet), så den bruger ikke defineEconomicTool.
  {
    name: "send_payment_reminder",
    auditAction: "reminder.send",
    description:
      "Sender en betalingspåmindelse til en kunde baseret på deres forfaldne fakturaer. Kræver at brugeren har forbundet både e-conomic og en email-connector (Outlook eller Gmail).",
    schema: sendPaymentReminderSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    run: sendPaymentReminder,
  },
];

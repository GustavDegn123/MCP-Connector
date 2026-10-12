import * as z from "zod/v4";
import type { ConnectorTool, ToolSpec } from "../../tools/types.js";
import { DEFAULT_TIME_ZONE } from "../../lib/format.js";
import { personalConnectorBlocked } from "../../db/users.js";
import { DEFAULT_PAGE_SIZE, type DineroClient, type DineroPage, getDineroClient, MAX_PAGE_SIZE, withDineroClient } from "./auth.js";

const pageFields = {
  pageSize: z.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE).describe(`Antal pr. side (max ${MAX_PAGE_SIZE})`),
  page: z.number().int().min(0).default(0).describe("Sidenummer, 0 = første side"),
};

const guid = (what: string) => z.guid().describe(`${what}s guid i Dinero`);
const searchField = z.string().trim().min(1).max(200).optional();

const INVOICE_STATUSES = ["Draft", "Booked", "Paid", "OverPaid", "Overdue"] as const;
const UNITS = [
  "hours", "parts", "km", "day", "week", "month", "kilogram", "cubicMetre", "set", "litre",
  "box", "case", "carton", "metre", "package", "shipment", "squareMetre", "session", "tonne",
] as const;

export const listInvoicesSchema = z
  .object({
    status: z.array(z.enum(INVOICE_STATUSES)).min(1).optional()
      .describe("Filtrér på status: Draft (kladde), Booked (bogført, ikke betalt), Paid, OverPaid, Overdue (forfalden)"),
    search: searchField.describe("Fritekstsøgning i fakturanummer, kundenavn, beskrivelse og beløb"),
    contactGuid: z.guid().optional().describe("Kun fakturaer til denne kontakt"),
    startDate: z.iso.date().optional().describe("Fra dato (YYYY-MM-DD); kræver endDate. Påvirker ikke kladder"),
    endDate: z.iso.date().optional().describe("Til dato (YYYY-MM-DD); kræver startDate"),
    ...pageFields,
  })
  .refine((v) => !v.startDate === !v.endDate, { message: "startDate og endDate skal angives sammen" });

export const getInvoiceSchema = z.object({ guid: guid("Faktura") });

export const createInvoiceSchema = z.object({
  contactGuid: guid("Kunde").describe("Kundens ContactGuid (find den med dinero_list_contacts)"),
  date: z.iso.date().optional().describe("Fakturadato (YYYY-MM-DD); standard er i dag"),
  description: z.string().trim().max(500).optional().describe("Overskrift på fakturaen, fx 'Faktura for oktober'"),
  comment: z.string().trim().max(2000).optional().describe("Kommentar der vises på fakturaen"),
  currency: z.string().trim().length(3).toUpperCase().optional().describe("Valuta, fx DKK eller EUR; standard er DKK"),
  paymentConditionNumberOfDays: z.number().int().min(0).max(365).optional()
    .describe("Betalingsfrist i dage netto; standard er kundens betalingsbetingelser"),
  lines: z
    .array(
      z
        .object({
          productGuid: z.guid().optional().describe("Produktets guid (valgfrit); pris, enhed og konto tages fra produktet"),
          description: z.string().trim().min(1).max(2500).optional().describe("Linjetekst; påkrævet uden produkt"),
          quantity: z.number().positive().describe("Antal"),
          unitPrice: z.number().optional().describe("Stykpris ekskl. moms; påkrævet uden produkt"),
          unit: z.enum(UNITS).optional().describe("Enhed; standard er produktets enhed eller 'parts' (stk.)"),
          discount: z.number().min(0).max(100).default(0).describe("Rabat i procent"),
          accountNumber: z.number().int().positive().optional().describe("Salgskonto; standard er produktets konto eller organisationens første omsætningskonto"),
        })
        .refine((l) => l.productGuid || (l.description && l.unitPrice !== undefined), {
          message: "En linje uden productGuid skal have description og unitPrice",
        }),
    )
    .min(1)
    .max(100)
    .describe("Fakturalinjer"),
});

export const listContactsSchema = z.object({
  search: searchField.describe("Søg i navn (delvist match, ikke versalfølsomt)"),
  email: searchField.describe("Søg i email (delvist match)"),
  vatNumber: searchField.describe("CVR-/momsnummer (eksakt)"),
  ...pageFields,
});

export const getContactSchema = z.object({ guid: guid("Kontakt") });

export const createContactSchema = z.object({
  name: z.string().trim().min(1).max(255).describe("Firmanavn eller personens navn"),
  isPerson: z.boolean().default(false).describe("true for en privatperson, false for en virksomhed"),
  countryKey: z.string().trim().length(2).toUpperCase().default("DK").describe("Landekode, fx DK, SE eller DE"),
  street: z.string().trim().max(255).optional(),
  zipCode: z.string().trim().max(20).optional(),
  city: z.string().trim().max(100).optional(),
  email: z.email().optional(),
  phone: z.string().trim().max(50).optional(),
  webpage: z.string().trim().max(255).optional(),
  attPerson: z.string().trim().max(255).optional().describe("Att.-person (kun virksomheder)"),
  vatNumber: z.string().trim().max(30).optional().describe("CVR-/momsnummer (kun virksomheder)"),
  eanNumber: z.string().trim().max(13).optional().describe("EAN-nummer til e-faktura (kun virksomheder)"),
  paymentConditionNumberOfDays: z.number().int().min(0).max(365).optional().describe("Betalingsfrist i dage netto; standard er organisationens"),
});

export const listProductsSchema = z.object({
  search: searchField.describe("Fritekstsøgning i produktnavn og varenummer"),
  ...pageFields,
});

export const getAccountBalanceSchema = z.object({
  year: z.string().trim().regex(/^\d{4}$/).optional().describe("Regnskabsår, fx '2026'; standard er det aktuelle"),
  includeZero: z.boolean().default(false).describe("Medtag konti med saldo 0"),
});

// --- Dinero-typer (kun de felter vi bruger) ---

interface InvoiceListItem {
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

interface InvoiceLine {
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

interface Invoice {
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

interface Contact {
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

interface Product {
  ProductGuid: string;
  Name?: string | null;
  ProductNumber?: string | null;
  BaseAmountValue: number;
  BaseAmountValueInclVat?: number;
  Unit: string;
  AccountNumber: number;
  Comment?: string | null;
}

interface EntryAccount {
  AccountNumber: number;
  Name: string;
  IsHidden?: boolean;
  Category?: string;
}

interface AccountingYear {
  Name: string;
  FromDate: string;
  ToDate: string;
}

// --- Formatering ---

function json(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

// Gør det tydeligt for AI'en, om der er flere sider, og hvordan den næste hentes.
function paged<T>(page: DineroPage<T>, items: unknown[]) {
  const { Page, PageSize, ResultWithoutFilter } = page.Pagination;
  return {
    total: ResultWithoutFilter,
    page: Page,
    pageSize: PageSize,
    nextPage: (Page + 1) * PageSize < ResultWithoutFilter ? Page + 1 : undefined,
    items,
  };
}

function today(): string {
  // sv-SE giver ISO-formatet YYYY-MM-DD.
  return new Intl.DateTimeFormat("sv-SE", { timeZone: DEFAULT_TIME_ZONE }).format(new Date());
}

// queryFilter-værdier står i enkelte anførselstegn, og ";" adskiller betingelser; begge fjernes fra søgeteksten.
function filterValue(value: string): string {
  return value.replace(/[';]/g, "");
}

function invoiceDetails(invoice: Invoice) {
  return {
    guid: invoice.Guid,
    number: invoice.Number || undefined, // Kladder har nummer 0, indtil de bogføres.
    status: invoice.PaymentStatus ?? invoice.Status,
    contact: { guid: invoice.ContactGuid, name: invoice.ContactName },
    date: invoice.Date,
    paymentDate: invoice.PaymentDate,
    paymentCondition: `${invoice.PaymentConditionType ?? "Netto"} ${invoice.PaymentConditionNumberOfDays} dage`,
    currency: invoice.Currency ?? "DKK",
    description: invoice.Description,
    comment: invoice.Comment || undefined,
    address: invoice.Address || undefined,
    totalExclVat: invoice.TotalExclVat,
    totalVat: invoice.TotalVat,
    totalInclVat: invoice.TotalInclVat,
    mailOutStatus: invoice.MailOutStatus,
    lines: invoice.ProductLines.map((l) => ({
      productGuid: l.ProductGuid ?? undefined,
      description: l.Description,
      comments: l.Comments || undefined,
      quantity: l.Quantity,
      unit: l.Unit,
      unitPrice: l.BaseAmountValue,
      discount: l.Discount || undefined,
      totalExclVat: l.TotalAmount,
      totalInclVat: l.TotalAmountInclVat,
      account: l.AccountName ? `${l.AccountNumber} ${l.AccountName}` : l.AccountNumber,
    })),
  };
}

const CONTACT_LIST_FIELDS = "ContactGuid,Name,IsPerson,Email,Phone,City,VatNumber";

// --- Dinero-kald: med brugerens klient (dinero_connections) ---

export async function listInvoices(client: DineroClient, { status, search, contactGuid, startDate, endDate, page, pageSize }: z.output<typeof listInvoicesSchema>): Promise<string> {
  const result = await client.get<DineroPage<InvoiceListItem>>("/invoices", {
    fields: "Number,Guid,ContactName,ContactGuid,Date,PaymentDate,Description,Currency,Status,TotalExclVat,TotalInclVat,TotalInclVatInDkk,MailOutStatus",
    statusFilter: status?.join(","),
    freeTextSearch: search,
    queryFilter: contactGuid ? `ContactGuid eq '${contactGuid}'` : undefined,
    startDate,
    endDate,
    page,
    pageSize,
  });
  return json(
    paged(
      result,
      (result.Collection ?? []).map((i) => ({
        guid: i.Guid,
        number: i.Number || undefined,
        status: i.Status,
        contact: { guid: i.ContactGuid, name: i.ContactName },
        date: i.Date,
        paymentDate: i.PaymentDate,
        description: i.Description,
        currency: i.Currency,
        totalExclVat: i.TotalExclVat,
        totalInclVat: i.TotalInclVat,
        totalInclVatInDkk: i.Currency && i.Currency !== "DKK" ? i.TotalInclVatInDkk : undefined,
        mailOutStatus: i.MailOutStatus,
      })),
    ),
  );
}

export async function getInvoice(client: DineroClient, { guid }: z.output<typeof getInvoiceSchema>): Promise<string> {
  return json(invoiceDetails(await client.get<Invoice>(`/invoices/${guid}`)));
}

// Linjer uden konto bogføres på organisationens første synlige omsætningskonto (1000 med moms, 1050 hos momsfrie).
async function defaultSalesAccount(client: DineroClient): Promise<number> {
  const accounts = await client.get<EntryAccount[]>("/accounts/entry", { fields: "AccountNumber,Name,IsHidden,Category" });
  const turnover = accounts.filter((a) => a.Category === "Turnover" && !a.IsHidden).sort((a, b) => a.AccountNumber - b.AccountNumber);
  if (!turnover[0]) throw new Error("Fandt ingen omsætningskonto i Dinero. Angiv accountNumber på linjerne.");
  return turnover[0].AccountNumber;
}

export async function createInvoice(client: DineroClient, input: z.output<typeof createInvoiceSchema>): Promise<string> {
  const contact = await client.get<Contact>(`/contacts/${input.contactGuid}`);

  const productGuids = [...new Set(input.lines.flatMap((l) => (l.productGuid ? [l.productGuid] : [])))];
  const products = new Map(await Promise.all(productGuids.map(async (g) => [g, await client.get<Product>(`/products/${g}`)] as const)));
  const fallbackAccount = input.lines.some((l) => !l.accountNumber && !l.productGuid) ? await defaultSalesAccount(client) : undefined;

  const created = await client.post<{ Guid: string }>("/invoices", {
    ContactGuid: input.contactGuid,
    Date: input.date ?? today(),
    Description: input.description,
    Comment: input.comment,
    Currency: input.currency,
    PaymentConditionNumberOfDays: input.paymentConditionNumberOfDays,
    PaymentConditionType: input.paymentConditionNumberOfDays !== undefined ? "Netto" : undefined,
    ProductLines: input.lines.map((line) => {
      const product = line.productGuid ? products.get(line.productGuid) : undefined;
      return {
        ProductGuid: line.productGuid,
        // Med produkt skal Description være null; produktets navn bruges så.
        Description: product ? undefined : line.description,
        Comments: product ? line.description : undefined,
        Quantity: line.quantity,
        BaseAmountValue: line.unitPrice ?? product?.BaseAmountValue ?? 0,
        Unit: line.unit ?? product?.Unit ?? "parts",
        Discount: line.discount,
        AccountNumber: line.accountNumber ?? product?.AccountNumber ?? fallbackAccount,
        LineType: "Product",
      };
    }),
  });

  const invoice = await client.get<Invoice>(`/invoices/${created.Guid}`);
  return json({
    message: `Fakturakladde oprettet til ${contact.Name}. Den er ikke bogført eller sendt endnu.`,
    ...invoiceDetails(invoice),
  });
}

export async function listContacts(client: DineroClient, { search, email, vatNumber, page, pageSize }: z.output<typeof listContactsSchema>): Promise<string> {
  const conditions = [
    search && `Name contains '${filterValue(search)}'`,
    email && `Email contains '${filterValue(email)}'`,
    vatNumber && `VatNumber eq '${filterValue(vatNumber)}'`,
  ].filter(Boolean);
  const result = await client.get<DineroPage<Contact>>("/contacts", {
    fields: CONTACT_LIST_FIELDS,
    queryFilter: conditions.length ? conditions.join(";") : undefined,
    page,
    pageSize,
  });
  return json(
    paged(
      result,
      (result.Collection ?? []).map((c) => ({
        guid: c.ContactGuid,
        name: c.Name,
        isPerson: c.IsPerson,
        email: c.Email ?? undefined,
        phone: c.Phone ?? undefined,
        city: c.City ?? undefined,
        vatNumber: c.VatNumber ?? undefined,
      })),
    ),
  );
}

function contactDetails(c: Contact) {
  return {
    guid: c.ContactGuid,
    name: c.Name,
    isPerson: c.IsPerson,
    address: { street: c.Street, zipCode: c.ZipCode, city: c.City, country: c.CountryKey },
    email: c.Email,
    phone: c.Phone,
    webpage: c.Webpage,
    attPerson: c.AttPerson,
    vatNumber: c.VatNumber,
    eanNumber: c.EanNumber,
    paymentCondition: c.PaymentConditionType ? `${c.PaymentConditionType} ${c.PaymentConditionNumberOfDays ?? ""}`.trim() : undefined,
    companyStatus: c.CompanyStatus,
    createdAt: c.CreatedAt,
    updatedAt: c.UpdatedAt,
  };
}

export async function getContact(client: DineroClient, { guid }: z.output<typeof getContactSchema>): Promise<string> {
  return json(contactDetails(await client.get<Contact>(`/contacts/${guid}`)));
}

export async function createContact(client: DineroClient, input: z.output<typeof createContactSchema>): Promise<string> {
  // Dinero anbefaler at genbruge en eksisterende kontakt; samme CVR-nummer er næsten altid en dublet.
  if (input.vatNumber) {
    const existing = await client.get<DineroPage<Contact>>("/contacts", {
      fields: "ContactGuid,Name",
      queryFilter: `VatNumber eq '${filterValue(input.vatNumber)}'`,
      pageSize: 1,
    });
    const match = existing.Collection?.[0];
    if (match) throw new Error(`Der findes allerede en kontakt med CVR ${input.vatNumber}: ${match.Name} (guid ${match.ContactGuid}).`);
  }

  const company = !input.isPerson;
  const created = await client.post<{ ContactGuid: string }>("/contacts", {
    Name: input.name,
    IsPerson: input.isPerson,
    IsMember: false,
    UseCvr: false,
    CountryKey: input.countryKey,
    Street: input.street,
    ZipCode: input.zipCode,
    City: input.city,
    Email: input.email,
    Phone: input.phone,
    Webpage: input.webpage,
    // Felterne skal være null for privatpersoner.
    AttPerson: company ? input.attPerson : undefined,
    VatNumber: company ? input.vatNumber : undefined,
    EanNumber: company ? input.eanNumber : undefined,
    PaymentConditionType: input.paymentConditionNumberOfDays !== undefined ? "Netto" : undefined,
    PaymentConditionNumberOfDays: input.paymentConditionNumberOfDays,
  });
  const contact = await client.get<Contact>(`/contacts/${created.ContactGuid}`);
  return json({ message: `Kontakten ${contact.Name} er oprettet i Dinero.`, ...contactDetails(contact) });
}

export async function listProducts(client: DineroClient, { search, page, pageSize }: z.output<typeof listProductsSchema>): Promise<string> {
  const result = await client.get<DineroPage<Product>>("/products", {
    fields: "ProductGuid,Name,ProductNumber,BaseAmountValue,BaseAmountValueInclVat,Unit,AccountNumber,Comment",
    freeTextSearch: search,
    page,
    pageSize,
  });
  return json(
    paged(
      result,
      (result.Collection ?? []).map((p) => ({
        guid: p.ProductGuid,
        productNumber: p.ProductNumber ?? undefined,
        name: p.Name,
        unitPriceExclVat: p.BaseAmountValue,
        unitPriceInclVat: p.BaseAmountValueInclVat,
        unit: p.Unit,
        accountNumber: p.AccountNumber,
        comment: p.Comment || undefined,
      })),
    ),
  );
}

// Det regnskabsår, dagens dato ligger i; ellers det seneste.
async function currentAccountingYear(client: DineroClient): Promise<string> {
  const years = await client.get<AccountingYear[]>("/accountingyears");
  const date = today();
  const year = years.find((y) => y.FromDate <= date && date <= y.ToDate) ?? [...years].sort((a, b) => b.ToDate.localeCompare(a.ToDate))[0];
  if (!year) throw new Error("Dinero-organisationen har intet regnskabsår endnu.");
  return year.Name;
}

export async function getAccountBalance(client: DineroClient, { year, includeZero }: z.output<typeof getAccountBalanceSchema>): Promise<string> {
  const accountingYear = year ?? (await currentAccountingYear(client));
  const lines = await client.get<{ AccountNumber: number; AccountName?: string | null; Amount: number }[]>(
    `/${encodeURIComponent(accountingYear)}/reports/saldo`,
    { showZeroAccount: includeZero, includeSummaryAccount: true },
  );
  return json({
    accountingYear,
    note: "Saldobalance (resultat og balance). Konti med navne som 'Omsætning i alt' er sumkonti.",
    accounts: lines.map((l) => ({ accountNumber: l.AccountNumber, name: l.AccountName, amount: l.Amount })),
  });
}

// --- Til bekræftelsesboksen i chatten; undefined hvis Dinero ikke er tilgængelig eller opslaget fejler ---

export async function dineroContactName(userId: string, contactGuid: string): Promise<string | undefined> {
  try {
    if (await personalConnectorBlocked(userId, "dinero")) return undefined;
    const client = await getDineroClient(userId);
    return client ? (await client.get<Contact>(`/contacts/${contactGuid}`)).Name : undefined;
  } catch {
    return undefined;
  }
}

// Dinero er en personlig connector: kræver at organisationen har slået den til, og at brugeren har forbundet sin konto.
function defineDineroTool<S extends z.ZodObject>(tool: ToolSpec<S, DineroClient>): ConnectorTool {
  return {
    ...tool,
    run: async (ctx, input) => {
      const args = tool.schema.parse(input);
      const blocked = await personalConnectorBlocked(ctx.userId, "dinero");
      if (blocked) throw new Error(blocked);
      return withDineroClient(ctx.userId, (client) => tool.run(client, args));
    },
  };
}

export const dineroTools: ConnectorTool[] = [
  defineDineroTool({
    name: "dinero_list_invoices",
    description: "Viser salgsfakturaer i Dinero (nyeste først) med status, kunde og beløb. Kan filtrere på status (fx Overdue for forfaldne), kunde, periode og fritekst.",
    schema: listInvoicesSchema,
    annotations: { readOnlyHint: true },
    run: listInvoices,
  }),
  defineDineroTool({
    name: "dinero_get_invoice",
    description: "Henter én Dinero-faktura med linjer (varer, antal, pris, konto), moms, totaler og betalingsstatus",
    schema: getInvoiceSchema,
    annotations: { readOnlyHint: true },
    run: getInvoice,
  }),
  defineDineroTool({
    name: "dinero_create_invoice",
    auditAction: "invoice.create",
    description:
      "Opretter en fakturakladde i Dinero til en eksisterende kontakt. Priser er ekskl. moms. Linjer kan bruge et produkt (pris, enhed og konto tages derfra) eller fri tekst med pris. Kladden bogføres og sendes ikke.",
    schema: createInvoiceSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    run: createInvoice,
  }),
  defineDineroTool({
    name: "dinero_list_contacts",
    description: "Viser kontakter (kunder og leverandører) i Dinero. Kan søge på navn, email eller CVR-nummer. Brug den til at finde en kundes guid, før der oprettes en faktura.",
    schema: listContactsSchema,
    annotations: { readOnlyHint: true },
    run: listContacts,
  }),
  defineDineroTool({
    name: "dinero_get_contact",
    description: "Henter alle oplysninger om én Dinero-kontakt: adresse, email, telefon, CVR, EAN og betalingsbetingelser",
    schema: getContactSchema,
    annotations: { readOnlyHint: true },
    run: getContact,
  }),
  defineDineroTool({
    name: "dinero_create_contact",
    auditAction: "contact.create",
    description: "Opretter en kontakt (kunde) i Dinero. Søg først med dinero_list_contacts, så der ikke oprettes dubletter; findes CVR-nummeret allerede, afvises oprettelsen.",
    schema: createContactSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    run: createContact,
  }),
  defineDineroTool({
    name: "dinero_list_products",
    description: "Viser produkter i Dinero med varenummer, pris ekskl./inkl. moms, enhed og salgskonto. Kan søge på navn og varenummer.",
    schema: listProductsSchema,
    annotations: { readOnlyHint: true },
    run: listProducts,
  }),
  defineDineroTool({
    name: "dinero_get_account_balance",
    description: "Henter saldobalancen fra Dinero for et regnskabsår: saldo pr. konto for både resultat (omsætning, omkostninger) og balance (bank, debitorer, moms, egenkapital)",
    schema: getAccountBalanceSchema,
    annotations: { readOnlyHint: true },
    run: getAccountBalance,
  }),
];

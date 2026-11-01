import * as z from "zod/v4";
import { defineOpenTool, type ConnectorTool, type ToolSpec } from "../../tools/types.js";
import { getLatestSyncJobs, getSyncedContact, getSyncedContacts, getSyncedInvoices, getSyncedInvoicesByIds, type SyncedContact, type SyncedInvoice } from "../../db/sync.js";
import { getUserByEmail, hasAccess } from "../../db/users.js";
import { DEFAULT_TIME_ZONE } from "../../lib/format.js";

// Data fra organisationens regnskabssystemer (Dinero, e-conomic), som sync-jobbene har gemt i sync-schemaet (jobs/sync-all.ts).
// Kun læsning, og ingen kald til regnskabssystemernes API'er: tallene er så friske som seneste sync (get_sync_status).
// Alle opslag filtrerer på brugerens org_id. Fakturabeløb er inkl. moms i fakturaens valuta.

export const getSyncStatusSchema = z.object({});

const SOURCES = ["dinero", "economic"] as const;
const INVOICE_STATES = ["paid", "overdue", "sent", "draft"] as const;
type InvoiceState = (typeof INVOICE_STATES)[number];

const SOURCE_NAMES: Record<string, string> = { dinero: "Dinero", economic: "e-conomic" };
const ENTITY_NAMES: Record<string, string> = { contacts: "kontakter", invoices: "fakturaer", products: "produkter" };
const STATUS_NAMES: Record<string, string> = { pending: "venter", running: "kører", completed: "gennemført", failed: "fejlet" };

const MAX_INVOICES = 50;
const MAX_CONTACTS = 100;

const sourceField = z.enum(SOURCES).optional().describe("Kun data fra dette system: dinero eller economic (e-conomic)");

export const listSyncedInvoicesSchema = z.object({
  source: sourceField,
  status: z.enum(INVOICE_STATES).optional().describe("Kun fakturaer med denne status: paid (betalt), overdue (forfalden), sent (sendt, ikke forfalden) eller draft (kladde)"),
  from: z.iso.date().optional().describe("Fakturadato fra og med, YYYY-MM-DD"),
  to: z.iso.date().optional().describe("Fakturadato til og med, YYYY-MM-DD"),
});

export const listSyncedContactsSchema = z.object({
  source: sourceField,
  search: z.string().trim().min(1).max(200).optional().describe("Søg i navn og email (delvist match)"),
});

export const getInvoiceDetailsSchema = z.object({
  invoiceId: z.uuid().describe("Fakturaens id fra list_synced_invoices (ikke fakturanummeret)"),
});

const PERIODS = ["denne_måned", "sidste_måned", "dette_kvartal", "i_år"] as const;
type Period = (typeof PERIODS)[number];
const PERIOD_NAMES: Record<Period, string> = { denne_måned: "denne måned", sidste_måned: "sidste måned", dette_kvartal: "dette kvartal", i_år: "i år" };

export const getRevenueSummarySchema = z.object({
  period: z.enum(PERIODS).optional().describe("Periode efter fakturadato; uden periode bruges alle synkroniserede fakturaer"),
});

function json(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

const round = (value: number) => Math.round(value * 100) / 100;
// I dag som YYYY-MM-DD i dansk tid (sv-SE giver ISO-formatet).
const today = () => new Intl.DateTimeFormat("sv-SE", { timeZone: DEFAULT_TIME_ZONE }).format(new Date());
const formatTime = (iso: string) => new Intl.DateTimeFormat("da-DK", { dateStyle: "medium", timeStyle: "short", timeZone: DEFAULT_TIME_ZONE }).format(new Date(iso));

// Status på tværs af kilderne: Dinero gemmer fx "Paid", "Booked", "Overdue", "Draft"; e-conomic "paid", "sent", "overdue".
// En sendt faktura med passeret forfaldsdato er forfalden, også hvis den blev sendt efter seneste sync.
export function invoiceState(invoice: Pick<SyncedInvoice, "status" | "dueDate">, now = today()): InvoiceState {
  const status = (invoice.status ?? "").toLowerCase();
  if (status === "draft") return "draft";
  if (status === "paid" || status === "overpaid") return "paid";
  if (status === "overdue") return "overdue";
  return invoice.dueDate && invoice.dueDate < now ? "overdue" : "sent";
}

const contactKey = (source: string, externalId: string) => `${source}:${externalId}`;

function contactNames(contacts: SyncedContact[]): Map<string, string> {
  return new Map(contacts.map((c) => [contactKey(c.source, c.externalId), c.name]));
}

function contactAddress(c: SyncedContact): string | null {
  return [c.address, [c.zip, c.city].filter(Boolean).join(" ")].filter(Boolean).join(", ") || null;
}

// --- Organisationen ---

async function orgIdFor(userId: string): Promise<string> {
  const user = await getUserByEmail(userId);
  if (!hasAccess(user)) throw new Error("Brugeren har ikke adgang.");
  if (!user.orgId) throw new Error("Data fra regnskabssystemet kræver, at brugeren tilhører en organisation.");
  return user.orgId;
}

function defineSyncedDataTool<S extends z.ZodObject>(tool: ToolSpec<S, string>): ConnectorTool {
  return {
    ...tool,
    run: async (ctx, input) => {
      const args = tool.schema.parse(input);
      return tool.run(await orgIdFor(ctx.userId), args);
    },
  };
}

// --- Sync-status ---

async function getSyncStatus(userId: string): Promise<string> {
  const user = await getUserByEmail(userId);
  if (!hasAccess(user)) return "Brugeren har ikke adgang.";
  if (!user.orgId) return "Sync kræver, at brugeren tilhører en organisation.";

  const jobs = await getLatestSyncJobs(user.orgId);
  if (!jobs.length) return "Der er endnu ikke synkroniseret data fra eksterne systemer for organisationen.";

  const lines = jobs.map((job) => {
    const name = `${SOURCE_NAMES[job.connector] ?? job.connector}, ${ENTITY_NAMES[job.entity] ?? job.entity}`;
    const status = STATUS_NAMES[job.status] ?? job.status;
    const when = job.completedAt ? formatTime(job.completedAt) : job.startedAt ? `startet ${formatTime(job.startedAt)}` : "ikke startet";
    return `- ${name}: ${status} ${when}, ${job.recordsSynced} records${job.error ? ` (fejl: ${job.error})` : ""}`;
  });
  return [`Seneste sync for organisationen (kører automatisk kl. 6, 12 og 18):`, ...lines].join("\n");
}

// --- Fakturaer ---

function invoiceJson(invoice: SyncedInvoice, customer: string | null, now: string) {
  return {
    id: invoice.id,
    source: SOURCE_NAMES[invoice.source] ?? invoice.source,
    number: invoice.invoiceNumber,
    customer,
    status: invoiceState(invoice, now),
    amountInclVat: invoice.amount,
    currency: invoice.currency,
    invoiceDate: invoice.invoiceDate,
    dueDate: invoice.dueDate,
  };
}

async function listSyncedInvoices(orgId: string, { source, status, from, to }: z.output<typeof listSyncedInvoicesSchema>): Promise<string> {
  const [invoices, contacts] = await Promise.all([getSyncedInvoices(orgId, source, { from, to }), getSyncedContacts(orgId, source)]);
  const now = today();
  const matching = status ? invoices.filter((i) => invoiceState(i, now) === status) : invoices;
  const names = contactNames(contacts);
  const totals = new Map<string, number>();
  for (const i of matching) totals.set(i.currency ?? "DKK", (totals.get(i.currency ?? "DKK") ?? 0) + (i.amount ?? 0));
  return json({
    count: matching.length,
    shown: Math.min(matching.length, MAX_INVOICES),
    totalInclVat: Object.fromEntries([...totals].map(([currency, sum]) => [currency, round(sum)])),
    invoices: matching
      .slice(0, MAX_INVOICES)
      .map((i) => invoiceJson(i, i.contactExternalId ? (names.get(contactKey(i.source, i.contactExternalId)) ?? null) : null, now)),
    note: matching.length > MAX_INVOICES ? `Viser de ${MAX_INVOICES} nyeste; indsnævr med status eller datoer for at se resten.` : undefined,
  });
}

// Linjerne gemmes, som kilden leverer dem; her bringes de på samme form.
function invoiceLines(source: string, lines: unknown) {
  if (!Array.isArray(lines)) return [];
  const num = (value: unknown) => (typeof value === "number" ? value : null);
  const str = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
  return lines.map((raw: Record<string, unknown>) => {
    if (source === "dinero") {
      return { description: str(raw.Description), quantity: num(raw.Quantity), unit: str(raw.Unit), unitPriceExclVat: num(raw.BaseAmountValue), totalExclVat: num(raw.TotalAmount) };
    }
    const unit = raw.unit as { name?: unknown } | undefined;
    const product = raw.product as { productNumber?: unknown } | undefined;
    return {
      description: str(raw.description),
      productNumber: str(product?.productNumber),
      quantity: num(raw.quantity),
      unit: str(unit?.name),
      unitPriceExclVat: num(raw.unitNetPrice),
      totalExclVat: num(raw.totalNetAmount),
    };
  });
}

async function getInvoiceDetails(orgId: string, { invoiceId }: z.output<typeof getInvoiceDetailsSchema>): Promise<string> {
  const [invoice] = await getSyncedInvoicesByIds(orgId, [invoiceId]);
  if (!invoice) throw new Error("Fakturaen findes ikke.");
  const contact = invoice.contactExternalId ? await getSyncedContact(orgId, invoice.source, invoice.contactExternalId) : null;
  return json({
    ...invoiceJson(invoice, contact?.name ?? null, today()),
    paidDate: invoice.paidDate,
    syncedAt: invoice.syncedAt,
    contact: contact
      ? { name: contact.name, contactPerson: contact.contactPerson, email: contact.email, phone: contact.phone, address: contactAddress(contact) }
      : null,
    lines: invoiceLines(invoice.source, invoice.lines),
  });
}

// --- Kontakter ---

async function listSyncedContacts(orgId: string, { source, search }: z.output<typeof listSyncedContactsSchema>): Promise<string> {
  const contacts = await getSyncedContacts(orgId, source);
  const term = search?.toLowerCase();
  const matching = term ? contacts.filter((c) => c.name.toLowerCase().includes(term) || (c.email ?? "").toLowerCase().includes(term)) : contacts;
  return json({
    count: matching.length,
    shown: Math.min(matching.length, MAX_CONTACTS),
    contacts: matching.slice(0, MAX_CONTACTS).map((c) => ({
      source: SOURCE_NAMES[c.source] ?? c.source,
      name: c.name,
      email: c.email,
      phone: c.phone,
      address: contactAddress(c),
    })),
    note: matching.length > MAX_CONTACTS ? `Viser de første ${MAX_CONTACTS} alfabetisk; brug search for at finde en bestemt kunde.` : undefined,
  });
}

// --- Omsætning ---

// Periodens første og sidste dato (YYYY-MM-DD) i dansk tid; perioder, der ikke er slut, går til og med i dag.
function periodRange(period: Period, now: string): { from: string; to: string } {
  const [year, month] = now.split("-").map(Number) as [number, number];
  const pad = (n: number) => String(n).padStart(2, "0");
  const lastDay = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
  switch (period) {
    case "denne_måned":
      return { from: `${year}-${pad(month)}-01`, to: now };
    case "sidste_måned": {
      const [y, m] = month === 1 ? [year - 1, 12] : [year, month - 1];
      return { from: `${y}-${pad(m)}-01`, to: `${y}-${pad(m)}-${pad(lastDay(y, m))}` };
    }
    case "dette_kvartal":
      return { from: `${year}-${pad(Math.floor((month - 1) / 3) * 3 + 1)}-01`, to: now };
    case "i_år":
      return { from: `${year}-01-01`, to: now };
  }
}

// Tallene er i DKK; fakturaer i andre valutaer tælles separat. Kladder er ikke faktureret og tæller ikke med.
async function getRevenueSummary(orgId: string, { period }: z.output<typeof getRevenueSummarySchema>): Promise<string> {
  const now = today();
  const range = period ? periodRange(period, now) : undefined;
  const invoices = (await getSyncedInvoices(orgId, undefined, range)).filter((i) => invoiceState(i, now) !== "draft");
  const dkk = invoices.filter((i) => (i.currency ?? "DKK") === "DKK");
  const sum = (list: SyncedInvoice[]) => round(list.reduce((total, i) => total + (i.amount ?? 0), 0));
  const byState = (state: InvoiceState) => dkk.filter((i) => invoiceState(i, now) === state);
  const [paid, overdue, sent] = [byState("paid"), byState("overdue"), byState("sent")];
  return json({
    period: period ? PERIOD_NAMES[period] : "alle synkroniserede fakturaer",
    from: range?.from,
    to: range?.to,
    currency: "DKK",
    amountsInclVat: true,
    invoices: dkk.length,
    total: sum(dkk),
    paid: { count: paid.length, amount: sum(paid) },
    overdue: { count: overdue.length, amount: sum(overdue) },
    // Udestående: sendt og ikke betalt (forfaldne og ikke-forfaldne).
    outstanding: { count: overdue.length + sent.length, amount: round(sum(overdue) + sum(sent)) },
    averageInvoice: dkk.length ? round(sum(dkk) / dkk.length) : null,
    otherCurrencyInvoices: invoices.length - dkk.length || undefined,
    note: "Beløbene er hele fakturabeløb; delvise indbetalinger på ubetalte fakturaer fremgår ikke.",
  });
}

export const syncTools: ConnectorTool[] = [
  defineOpenTool({
    name: "get_sync_status",
    auditAction: "sync.status",
    description: "Viser hvornår data sidst blev synkroniseret fra eksterne systemer",
    schema: getSyncStatusSchema,
    annotations: { title: "Sync-status", readOnlyHint: true, openWorldHint: false },
    run: (userId) => getSyncStatus(userId),
  }),
  defineSyncedDataTool({
    name: "list_synced_invoices",
    auditAction: "sync.invoices",
    description:
      "Viser fakturaer fra dit regnskabssystem (Dinero og e-conomic, som de var ved seneste sync). Fakturanummer, kunde, beløb inkl. moms, status, dato og forfaldsdato, " +
      "nyeste først. Kan filtreres på system, status og datointerval.",
    schema: listSyncedInvoicesSchema,
    annotations: { title: "Fakturaer", readOnlyHint: true, openWorldHint: false },
    run: listSyncedInvoices,
  }),
  defineSyncedDataTool({
    name: "list_synced_contacts",
    auditAction: "sync.contacts",
    description: "Viser kunder fra dit regnskabssystem (Dinero og e-conomic, som de var ved seneste sync): navn, email, telefon og adresse. Kan søges i navn og email.",
    schema: listSyncedContactsSchema,
    annotations: { title: "Kunder", readOnlyHint: true, openWorldHint: false },
    run: listSyncedContacts,
  }),
  defineSyncedDataTool({
    name: "get_invoice_details",
    auditAction: "sync.invoice",
    description: "Henter én faktura fra regnskabssystemet med alle linjer og kundens fulde kontaktoplysninger. Faktura-id'et findes i list_synced_invoices.",
    schema: getInvoiceDetailsSchema,
    annotations: { title: "Fakturaoplysninger", readOnlyHint: true, openWorldHint: false },
    run: getInvoiceDetails,
  }),
  defineSyncedDataTool({
    name: "get_revenue_summary",
    auditAction: "sync.revenue",
    description:
      "Viser omsætning og betalingsstatus fra dit regnskabssystem: antal fakturaer, samlet beløb, heraf betalt, forfalden og udestående (penge til gode), " +
      "og gennemsnitlig fakturastørrelse, for denne måned, sidste måned, dette kvartal, i år eller alle fakturaer.",
    schema: getRevenueSummarySchema,
    annotations: { title: "Omsætningsoverblik", readOnlyHint: true, openWorldHint: false },
    run: getRevenueSummary,
  }),
];

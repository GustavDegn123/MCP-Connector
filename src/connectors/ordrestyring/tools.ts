import * as z from "zod/v4";
import { personalConnectorBlocked } from "../../db/users.js";
import type { ConnectorTool, ToolSpec } from "../../tools/types.js";
import { getOrdrestyringClient, withOrdrestyringClient } from "./auth.js";
import { logWarning } from "../../lib/log.js";
import { addDays, byId, daysBetween, inPeriod, isoWeek, matches, mondayOf, paged, round2, sum, today } from "../../lib/listing.js";
import type { OrdrestyringApi, OrdrestyringCase, OrdrestyringDebtor, OrdrestyringHours, OrdrestyringInvoice, OrdrestyringMaterial, OrdrestyringUser } from "./types.js";

// Ordrestyring.dk-tools: sager, kunder (debitorer), tidsregistrering, materialer, fakturaer, medarbejdere, kalender og et
// samlet overblik. Klienten giver hele lister (client.ts følger cursoren), og filtrering, søgning og summering sker her, så
// demo mode (mock-data.ts) og live svarer ens. Beløb er i DKK ekskl. moms, medmindre feltet siger inkl.
// De skrivende tools (opret sag og debitor, skift sagsstatus, tilknyt dokument) kræver brugerens bekræftelse i chatten
// (api/chat-tools.ts, ordrestyringConfirmDetails nederst); i demo mode huskes de kun i processen.

const MAX_ITEMS = 100;
const DEMO_NOTE = "Demo mode: eksempeldata fra en fiktiv tømrervirksomhed. Intet er hentet fra eller sendt til Ordrestyring.";

const id = (what: string) => z.number().int().min(1).describe(what);
const date = (what: string) => z.iso.date().optional().describe(`${what} (YYYY-MM-DD)`);
const search = z.string().trim().min(1).max(200).optional().describe("Fritekstsøgning (alle ord skal indgå, delvist match)");
const query = z.string().trim().min(1).max(200).describe("Søgetekst; alle ord skal indgå (delvist match)");
const period = { fromDate: date("Fra dato"), toDate: date("Til dato") };
const page = {
  limit: z.number().int().min(1).max(MAX_ITEMS).default(25).describe(`Antal rækker (højst ${MAX_ITEMS})`),
  offset: z.number().int().min(0).default(0).describe("Spring så mange rækker over (brug nextOffset fra forrige svar)"),
};

// --- Schemas ---

export const emptySchema = z.object({});

export const listCasesSchema = z.object({
  status: z.string().trim().min(1).max(50).optional().describe("Kun sager med denne status, fx Tilbud, Planlagt, Igangværende eller Afsluttet"),
  debtorId: id("Kun sager for denne kunde (list_ordrestyring_customers)").optional(),
  search: search.describe("Søg i sagsnummer og titel"),
  ...page,
});

export const caseIdSchema = z.object({ caseId: id("Sagens id (fra list_ordrestyring_cases)") });
export const searchSchema = z.object({ query, limit: page.limit });

export const listCustomersSchema = z.object({ search: search.describe("Søg i navn, by og kundenummer"), ...page });
export const debtorIdSchema = z.object({ debtorId: id("Kundens id (fra list_ordrestyring_customers)") });

export const listHoursSchema = z.object({
  caseId: id("Kun timer på denne sag").optional(),
  userId: id("Kun denne medarbejders timer (list_ordrestyring_users)").optional(),
  ...period,
  ...page,
});

const HOUR_GROUPS = ["case", "user", "week", "month", "hourType"] as const;

export const hoursSummarySchema = z.object({
  groupBy: z.enum(HOUR_GROUPS).default("user").describe("Summér pr. sag (case), medarbejder (user), uge (week), måned (month) eller timetype (hourType)"),
  caseId: id("Kun timer på denne sag").optional(),
  userId: id("Kun denne medarbejders timer").optional(),
  ...period,
});

export const listMaterialsSchema = z.object({ caseId: id("Kun materialer på denne sag").optional(), search: search.describe("Søg i varetekst og varenummer"), ...period, ...page });
export const materialsSummarySchema = z.object({ caseId: id("Kun denne sag").optional(), ...period });

const INVOICE_STATUSES = ["Udkast", "Sendt", "Betalt", "Forfalden"] as const;

export const listInvoicesSchema = z.object({
  status: z.enum(INVOICE_STATUSES).optional().describe("Kun fakturaer med denne status; Sendt er sendte, der endnu ikke er forfaldne"),
  debtorId: id("Kun fakturaer til denne kunde").optional(),
  caseId: id("Kun fakturaer på denne sag").optional(),
  ...period,
  ...page,
});

export const invoiceIdSchema = z.object({ invoiceId: id("Fakturaens id (fra list_ordrestyring_invoices)") });
export const overdueSchema = z.object({ minDaysOverdue: z.number().int().min(1).max(3650).optional().describe("Kun fakturaer, der er mindst så mange dage over forfald") });

export const listUsersSchema = z.object({ departmentId: id("Kun medarbejdere i denne afdeling").optional(), search: search.describe("Søg i navn, email og rolle") });
export const userIdSchema = z.object({ userId: id("Medarbejderens id (fra list_ordrestyring_users)") });

export const listCalendarSchema = z.object({
  fromDate: date("Fra dato; standard er i dag"),
  toDate: date("Til dato; standard er 7 dage frem"),
  userId: id("Kun denne medarbejders kalender").optional(),
  caseId: id("Kun begivenheder på denne sag").optional(),
});

// Sagsstatus i skrivende kald: platformens nøgler oversat til Ordrestyrings egne statusser.
export const CASE_STATUSES = { quote: "Tilbud", planned: "Planlagt", in_progress: "Igangværende", completed: "Afsluttet", cancelled: "Annulleret" } as const;
export type CaseStatusKey = keyof typeof CASE_STATUSES;

const text = (max: number) => z.string().trim().min(1).max(max);
const optional = (max: number, what: string) => text(max).optional().describe(what);

export const quoteLineSchema = z.object({
  description: text(500).describe("Linjens tekst"),
  unit: text(20).default("stk").describe("Enhed, fx stk, m², timer"),
  quantity: z.number().positive().describe("Antal"),
  unit_price: z.number().min(0).describe("Pris pr. enhed ekskl. moms"),
});

export const createCaseSchema = z.object({
  title: text(200).describe("Sagens titel"),
  description: optional(4000, "Beskrivelse af opgaven"),
  debtor_id: id("Kundens debitor-id (fra list_ordrestyring_customers eller create_ordrestyring_debtor)").optional(),
  case_type: optional(100, "Sagstype, fx Renovering, Tilbygning, Tag"),
  address: optional(300, "Arbejdsadresse"),
  start_date: date("Startdato"),
  expected_end_date: date("Forventet slutdato"),
  quote_lines: z.array(quoteLineSchema).max(100).optional().describe("Tilbudslinjer, der følger med sagen; summen bliver sagens budget"),
});

export const createDebtorSchema = z.object({
  name: text(200).describe("Kundens navn (firma eller person)"),
  email: z.email().max(200).optional().describe("Email"),
  phone: optional(40, "Telefon"),
  cvr: z.string().trim().regex(/^\d{8}$/, "CVR er 8 cifre").optional().describe("CVR-nummer (8 cifre)"),
  address: optional(300, "Adresse"),
  contact_person: optional(200, "Kontaktperson"),
});

export const updateCaseStatusSchema = z.object({
  case_id: id("Sagens id (fra list_ordrestyring_cases)"),
  status: z.enum(Object.keys(CASE_STATUSES) as [CaseStatusKey, ...CaseStatusKey[]]).describe("Ny status: quote (Tilbud), planned (Planlagt), in_progress (Igangværende), completed (Afsluttet) eller cancelled (Annulleret)"),
});

export const addCaseDocumentSchema = z.object({
  case_id: id("Sagens id (fra list_ordrestyring_cases)"),
  document_name: text(200).describe("Dokumentets navn, fx Tilbud v2.pdf"),
  document_url: z.url().max(2000).describe("Link til dokumentet"),
  document_type: text(50).default("Andet").describe("Type, fx Tilbud, Tegning, Billede, Andet"),
});

// --- Hjælpere ---

const hoursValue = (h: OrdrestyringHours) => h.hours * h.hourlyRate;
const materialValue = (m: OrdrestyringMaterial) => m.quantity * m.unitPrice;

// Sendte fakturaer efter forfaldsdatoen er forfaldne.
function invoiceStatus(invoice: OrdrestyringInvoice, day: string): { status: string; overdueDays: number | null } {
  if (invoice.status === "Sendt" && invoice.dueDate < day) return { status: "Forfalden", overdueDays: daysBetween(invoice.dueDate, day) };
  return { status: invoice.status, overdueDays: null };
}

// Lister afkortes til limit/offset; demo-svar siger, at det er eksempeldata.
function answer(client: OrdrestyringApi, value: unknown): string {
  let result: Record<string, unknown>;
  if (Array.isArray(value)) {
    result = { count: value.length, items: value.slice(0, MAX_ITEMS) };
    if (value.length > MAX_ITEMS) result.note = `Viser de første ${MAX_ITEMS} af ${value.length}. Brug filtre for at indsnævre.`;
  } else {
    result = value && typeof value === "object" ? (value as Record<string, unknown>) : { value };
  }
  return JSON.stringify(client.demo ? { demo: DEMO_NOTE, ...result } : result, null, 2);
}

function notFound(what: string): never {
  throw new Error(`${what} findes ikke i Ordrestyring.`);
}

// --- Visninger ---

function caseView(c: OrdrestyringCase, debtors: Map<number, OrdrestyringDebtor>) {
  return {
    id: c.id,
    caseNumber: c.caseNumber,
    title: c.title,
    status: c.status,
    customer: c.debtorId ? (debtors.get(c.debtorId)?.name ?? null) : null,
    debtorId: c.debtorId,
    address: [c.address, [c.zipCode, c.city].filter(Boolean).join(" ")].filter(Boolean).join(", ") || null,
    startDate: c.startDate,
    endDate: c.endDate,
    budget: c.budget,
    updatedAt: c.updatedAt,
  };
}

function invoiceView(i: OrdrestyringInvoice, day: string, debtors: Map<number, OrdrestyringDebtor>, cases: Map<number, OrdrestyringCase>) {
  const { lines: _lines, ...rest } = i;
  return {
    ...rest,
    ...invoiceStatus(i, day),
    customer: debtors.get(i.debtorId)?.name ?? null,
    caseNumber: i.caseId ? (cases.get(i.caseId)?.caseNumber ?? null) : null,
  };
}

function hoursView(h: OrdrestyringHours, users: Map<number, OrdrestyringUser>, cases: Map<number, OrdrestyringCase>) {
  return { ...h, employee: users.get(h.userId)?.name ?? null, caseNumber: cases.get(h.caseId)?.caseNumber ?? null, value: round2(hoursValue(h)) };
}

// Fakturaer, der ikke er udkast, tæller som faktureret.
function invoiceTotals(invoices: OrdrestyringInvoice[], day: string) {
  const sent = invoices.filter((i) => i.status !== "Udkast");
  const unpaid = sent.filter((i) => i.status !== "Betalt");
  return {
    invoicedExclVat: sum(sent, (i) => i.amountExclVat),
    paidInclVat: sum(sent.filter((i) => i.status === "Betalt"), (i) => i.amountInclVat),
    outstandingInclVat: sum(unpaid, (i) => i.amountInclVat),
    overdueInclVat: sum(unpaid.filter((i) => invoiceStatus(i, day).status === "Forfalden"), (i) => i.amountInclVat),
    draftsExclVat: sum(invoices.filter((i) => i.status === "Udkast"), (i) => i.amountExclVat),
  };
}

// Registreret arbejde og materialer på en sag sammenholdt med budget og fakturering.
function caseEconomics(c: OrdrestyringCase, hours: OrdrestyringHours[], materials: OrdrestyringMaterial[], invoices: OrdrestyringInvoice[], day: string) {
  const labour = sum(hours, hoursValue);
  const materialCost = sum(materials, materialValue);
  const registered = round2(labour + materialCost);
  const totals = invoiceTotals(invoices, day);
  return {
    hours: sum(hours, (h) => h.hours),
    labourValue: labour,
    materialsValue: materialCost,
    registeredValue: registered,
    uninvoicedValue: round2(sum(hours.filter((h) => !h.invoiced), hoursValue) + sum(materials.filter((m) => !m.invoiced), materialValue)),
    ...totals,
    budget: c.budget,
    budgetUsedPct: c.budget ? Math.round((registered / c.budget) * 1000) / 10 : null,
    budgetRemaining: c.budget !== null ? round2(c.budget - registered) : null,
    invoicedOfBudgetPct: c.budget ? Math.round((totals.invoicedExclVat / c.budget) * 1000) / 10 : null,
  };
}

function groupHours(hours: OrdrestyringHours[], key: (h: OrdrestyringHours) => string | number, label: (k: string) => Record<string, unknown>) {
  const groups = new Map<string, OrdrestyringHours[]>();
  for (const h of hours) {
    const k = String(key(h));
    groups.set(k, [...(groups.get(k) ?? []), h]);
  }
  return [...groups.entries()].map(([k, entries]) => ({
    ...label(k),
    hours: sum(entries, (h) => h.hours),
    overtimeHours: sum(entries.filter((h) => h.hourType === "Overtid"), (h) => h.hours),
    value: sum(entries, hoursValue),
    entries: entries.length,
  }));
}

// --- Implementationer ---

async function listCases(client: OrdrestyringApi, args: z.output<typeof listCasesSchema>): Promise<string> {
  const [cases, debtors] = await Promise.all([client.cases(), client.debtors()]);
  const d = byId(debtors);
  const status = args.status?.toLowerCase();
  const found = cases.filter((c) => (!status || c.status.toLowerCase() === status) && (!args.debtorId || c.debtorId === args.debtorId) && matches([c.caseNumber, c.title], args.search));
  return answer(client, paged(found.map((c) => caseView(c, d)), args));
}

async function getCase(client: OrdrestyringApi, { caseId }: z.output<typeof caseIdSchema>): Promise<string> {
  const c = (await client.caseById(caseId)) ?? notFound(`Sagen med id ${caseId}`);
  const [debtors, hours, materials, invoices, users] = await Promise.all([client.debtors(), client.hours(), client.materials(), client.invoices(), client.users()]);
  const day = today();
  const d = byId(debtors);
  const u = byId(users);
  const caseHours = hours.filter((h) => h.caseId === caseId);
  const caseMaterials = materials.filter((m) => m.caseId === caseId);
  const caseInvoices = invoices.filter((i) => i.caseId === caseId);
  return answer(client, {
    ...caseView(c, d),
    description: c.description,
    customer: c.debtorId ? (d.get(c.debtorId) ?? null) : null,
    assignedUsers: c.assignedUserIds.map((userId) => ({ id: userId, name: u.get(userId)?.name ?? null, role: u.get(userId)?.role ?? null })),
    economics: caseEconomics(c, caseHours, caseMaterials, caseInvoices, day),
    hoursByUser: groupHours(caseHours, (h) => h.userId, (k) => ({ userId: Number(k), employee: u.get(Number(k))?.name ?? null })),
    materials: caseMaterials.map((m) => ({ ...m, total: round2(materialValue(m)) })),
    invoices: caseInvoices.map((i) => invoiceView(i, day, d, byId([c]))),
  });
}

async function searchCases(client: OrdrestyringApi, args: z.output<typeof searchSchema>): Promise<string> {
  const [cases, debtors] = await Promise.all([client.cases(), client.debtors()]);
  const d = byId(debtors);
  const found = cases.filter((c) => {
    const debtor = c.debtorId ? d.get(c.debtorId) : undefined;
    return matches([c.caseNumber, c.title, c.description, c.status, c.address, c.zipCode, c.city, debtor?.name, debtor?.contactPerson, debtor?.phone], args.query);
  });
  return answer(client, paged(found.map((c) => caseView(c, d)), { limit: args.limit, offset: 0 }));
}

async function caseSummary(client: OrdrestyringApi, { caseId }: z.output<typeof caseIdSchema>): Promise<string> {
  const c = (await client.caseById(caseId)) ?? notFound(`Sagen med id ${caseId}`);
  const [debtors, hours, materials, invoices, users] = await Promise.all([client.debtors(), client.hours(), client.materials(), client.invoices(), client.users()]);
  const u = byId(users);
  const caseHours = hours.filter((h) => h.caseId === caseId);
  return answer(client, {
    case: caseView(c, byId(debtors)),
    ...caseEconomics(c, caseHours, materials.filter((m) => m.caseId === caseId), invoices.filter((i) => i.caseId === caseId), today()),
    hoursByUser: groupHours(caseHours, (h) => h.userId, (k) => ({ userId: Number(k), employee: u.get(Number(k))?.name ?? null, role: u.get(Number(k))?.role ?? null })),
    lastRegistration: caseHours.map((h) => h.date).sort().at(-1) ?? null,
  });
}

const customerFields = (d: OrdrestyringDebtor) => [d.debtorNumber, d.name, d.address, d.zipCode, d.city, d.cvr, d.phone, d.email, d.contactPerson];

async function listCustomers(client: OrdrestyringApi, args: z.output<typeof listCustomersSchema>): Promise<string> {
  const [debtors, cases] = await Promise.all([client.debtors(), client.cases()]);
  const found = debtors.filter((d) => matches([d.debtorNumber, d.name, d.zipCode, d.city], args.search)).map((d) => ({ ...d, cases: cases.filter((c) => c.debtorId === d.id).length }));
  return answer(client, paged(found, args));
}

async function getCustomer(client: OrdrestyringApi, { debtorId }: z.output<typeof debtorIdSchema>): Promise<string> {
  const [debtors, cases, invoices] = await Promise.all([client.debtors(), client.cases(), client.invoices()]);
  const debtor = debtors.find((d) => d.id === debtorId) ?? notFound(`Kunden med id ${debtorId}`);
  const day = today();
  const d = byId(debtors);
  const customerInvoices = invoices.filter((i) => i.debtorId === debtorId);
  return answer(client, {
    ...debtor,
    cases: cases.filter((c) => c.debtorId === debtorId).map((c) => caseView(c, d)),
    invoices: invoiceTotals(customerInvoices, day),
    unpaidInvoices: customerInvoices.filter((i) => i.status === "Sendt").map((i) => invoiceView(i, day, d, byId(cases))),
  });
}

async function searchCustomers(client: OrdrestyringApi, args: z.output<typeof searchSchema>): Promise<string> {
  const debtors = await client.debtors();
  return answer(client, paged(debtors.filter((d) => matches(customerFields(d), args.query)), { limit: args.limit, offset: 0 }));
}

function filterHours(hours: OrdrestyringHours[], args: { caseId?: number; userId?: number; fromDate?: string; toDate?: string }) {
  return hours.filter((h) => (!args.caseId || h.caseId === args.caseId) && (!args.userId || h.userId === args.userId) && inPeriod(h.date, args));
}

async function listHours(client: OrdrestyringApi, args: z.output<typeof listHoursSchema>): Promise<string> {
  const [hours, users, cases] = await Promise.all([client.hours(), client.users(), client.cases()]);
  const found = filterHours(hours, args).sort((a, b) => b.date.localeCompare(a.date));
  const u = byId(users);
  const c = byId(cases);
  return answer(client, { totalHours: sum(found, (h) => h.hours), ...paged(found.map((h) => hoursView(h, u, c)), args) });
}

async function hoursSummary(client: OrdrestyringApi, args: z.output<typeof hoursSummarySchema>): Promise<string> {
  const [hours, users, cases] = await Promise.all([client.hours(), client.users(), client.cases()]);
  const found = filterHours(hours, args);
  const u = byId(users);
  const c = byId(cases);
  const groupings = {
    case: [(h: OrdrestyringHours) => h.caseId, (k: string) => ({ caseId: Number(k), caseNumber: c.get(Number(k))?.caseNumber ?? null, title: c.get(Number(k))?.title ?? null })],
    user: [(h: OrdrestyringHours) => h.userId, (k: string) => ({ userId: Number(k), employee: u.get(Number(k))?.name ?? null, role: u.get(Number(k))?.role ?? null })],
    week: [(h: OrdrestyringHours) => isoWeek(h.date), (k: string) => ({ week: k })],
    month: [(h: OrdrestyringHours) => h.date.slice(0, 7), (k: string) => ({ month: k })],
    hourType: [(h: OrdrestyringHours) => h.hourType, (k: string) => ({ hourType: k })],
  } as const;
  const [key, label] = groupings[args.groupBy];
  const groups = groupHours(found, key, label);
  const periodKey = (g: Record<string, unknown>) => String(g.week ?? g.month);
  if (args.groupBy === "week" || args.groupBy === "month") groups.sort((a, b) => periodKey(a).localeCompare(periodKey(b)));
  else groups.sort((a, b) => b.hours - a.hours);
  return answer(client, { groupBy: args.groupBy, period: { fromDate: args.fromDate ?? null, toDate: args.toDate ?? null }, totalHours: sum(found, (h) => h.hours), totalValue: sum(found, hoursValue), groups });
}

function filterMaterials(materials: OrdrestyringMaterial[], args: { caseId?: number; search?: string; fromDate?: string; toDate?: string }) {
  return materials.filter((m) => (!args.caseId || m.caseId === args.caseId) && inPeriod(m.date, args) && matches([m.description, m.itemNumber], args.search));
}

async function listMaterials(client: OrdrestyringApi, args: z.output<typeof listMaterialsSchema>): Promise<string> {
  const [materials, cases] = await Promise.all([client.materials(), client.cases()]);
  const c = byId(cases);
  const found = filterMaterials(materials, args).sort((a, b) => b.date.localeCompare(a.date));
  return answer(client, { totalValue: sum(found, materialValue), ...paged(found.map((m) => ({ ...m, caseNumber: c.get(m.caseId)?.caseNumber ?? null, total: round2(materialValue(m)) })), args) });
}

async function materialsSummary(client: OrdrestyringApi, args: z.output<typeof materialsSummarySchema>): Promise<string> {
  const [materials, cases] = await Promise.all([client.materials(), client.cases()]);
  const found = filterMaterials(materials, args);
  const perCase = cases
    .map((c) => {
      const items = found.filter((m) => m.caseId === c.id);
      return { caseId: c.id, caseNumber: c.caseNumber, title: c.title, lines: items.length, total: sum(items, materialValue), uninvoiced: sum(items.filter((m) => !m.invoiced), materialValue) };
    })
    .filter((row) => row.lines > 0)
    .sort((a, b) => b.total - a.total);
  return answer(client, { total: sum(found, materialValue), uninvoiced: sum(found.filter((m) => !m.invoiced), materialValue), cases: perCase });
}

async function listInvoices(client: OrdrestyringApi, args: z.output<typeof listInvoicesSchema>): Promise<string> {
  const [invoices, debtors, cases] = await Promise.all([client.invoices(), client.debtors(), client.cases()]);
  const day = today();
  const d = byId(debtors);
  const c = byId(cases);
  const found = invoices
    .map((i) => invoiceView(i, day, d, c))
    .filter((i) => (!args.status || i.status === args.status) && (!args.debtorId || i.debtorId === args.debtorId) && (!args.caseId || i.caseId === args.caseId) && inPeriod(i.date, args))
    .sort((a, b) => b.date.localeCompare(a.date));
  return answer(client, { totalInclVat: sum(found, (i) => i.amountInclVat), ...paged(found, args) });
}

async function getInvoice(client: OrdrestyringApi, { invoiceId }: z.output<typeof invoiceIdSchema>): Promise<string> {
  const invoice = (await client.invoiceById(invoiceId)) ?? notFound(`Fakturaen med id ${invoiceId}`);
  const [debtors, cases] = await Promise.all([client.debtors(), client.cases()]);
  return answer(client, { ...invoiceView(invoice, today(), byId(debtors), byId(cases)), lines: invoice.lines });
}

async function overdueInvoices(client: OrdrestyringApi, { minDaysOverdue }: z.output<typeof overdueSchema>): Promise<string> {
  const [invoices, debtors, cases] = await Promise.all([client.invoices(), client.debtors(), client.cases()]);
  const day = today();
  const d = byId(debtors);
  const c = byId(cases);
  const overdue = invoices
    .map((i) => invoiceView(i, day, d, c))
    .filter((i) => i.status === "Forfalden" && (i.overdueDays ?? 0) >= (minDaysOverdue ?? 1))
    .sort((a, b) => (b.overdueDays ?? 0) - (a.overdueDays ?? 0))
    // Kontaktoplysningerne, så der kan rykkes med det samme.
    .map((i) => ({ ...i, contact: (({ phone, email, contactPerson }) => ({ phone, email, contactPerson }))(d.get(i.debtorId) ?? { phone: null, email: null, contactPerson: null }) }));
  return answer(client, { date: day, count: overdue.length, totalInclVat: sum(overdue, (i) => i.amountInclVat), items: overdue });
}

async function listUsers(client: OrdrestyringApi, args: z.output<typeof listUsersSchema>): Promise<string> {
  const [users, departments] = await Promise.all([client.users(), client.departments()]);
  const dep = byId(departments);
  const found = users.filter((u) => (!args.departmentId || u.departmentId === args.departmentId) && matches([u.name, u.email, u.role], args.search));
  return answer(client, { departments, items: found.map((u) => ({ ...u, department: u.departmentId ? (dep.get(u.departmentId)?.name ?? null) : null })) });
}

async function getUser(client: OrdrestyringApi, { userId }: z.output<typeof userIdSchema>): Promise<string> {
  const [users, departments, cases, hours, debtors] = await Promise.all([client.users(), client.departments(), client.cases(), client.hours(), client.debtors()]);
  const user = users.find((u) => u.id === userId) ?? notFound(`Medarbejderen med id ${userId}`);
  const day = today();
  const recent = hours.filter((h) => h.userId === userId && h.date >= addDays(day, -30));
  const d = byId(debtors);
  return answer(client, {
    ...user,
    department: user.departmentId ? (departments.find((x) => x.id === user.departmentId)?.name ?? null) : null,
    openCases: cases.filter((c) => c.assignedUserIds.includes(userId) && c.status !== "Afsluttet").map((c) => caseView(c, d)),
    hoursLast30Days: sum(recent, (h) => h.hours),
    hoursThisWeek: sum(recent.filter((h) => h.date >= mondayOf(day)), (h) => h.hours),
  });
}

async function listCalendar(client: OrdrestyringApi, args: z.output<typeof listCalendarSchema>): Promise<string> {
  const [events, users, cases] = await Promise.all([client.calendarEvents(), client.users(), client.cases()]);
  const day = today();
  const fromDate = args.fromDate ?? day;
  const toDate = args.toDate ?? addDays(fromDate, 7);
  const u = byId(users);
  const c = byId(cases);
  const found = events
    .filter((e) => e.start.slice(0, 10) <= toDate && e.end.slice(0, 10) >= fromDate && (!args.userId || e.userId === args.userId) && (!args.caseId || e.caseId === args.caseId))
    .sort((a, b) => a.start.localeCompare(b.start))
    .map((e) => ({ ...e, employee: e.userId ? (u.get(e.userId)?.name ?? null) : null, caseNumber: e.caseId ? (c.get(e.caseId)?.caseNumber ?? null) : null }));
  return answer(client, { fromDate, toDate, count: found.length, items: found.slice(0, MAX_ITEMS) });
}

async function businessOverview(client: OrdrestyringApi): Promise<string> {
  const [cases, debtors, hours, materials, invoices, users, events] = await Promise.all([client.cases(), client.debtors(), client.hours(), client.materials(), client.invoices(), client.users(), client.calendarEvents()]);
  const day = today();
  const d = byId(debtors);
  const u = byId(users);
  const caseRows = (status: string) => cases.filter((c) => c.status === status);
  const economics = (c: OrdrestyringCase) => caseEconomics(c, hours.filter((h) => h.caseId === c.id), materials.filter((m) => m.caseId === c.id), invoices.filter((i) => i.caseId === c.id), day);

  const active = caseRows("Igangværende").map((c) => {
    const e = economics(c);
    return { ...caseView(c, d), budgetUsedPct: e.budgetUsedPct, uninvoicedValue: e.uninvoicedValue, invoicedExclVat: e.invoicedExclVat };
  });
  const uninvoiced = cases
    .map((c) => ({ caseNumber: c.caseNumber, title: c.title, status: c.status, amount: economics(c).uninvoicedValue }))
    .filter((row) => row.amount > 0)
    .sort((a, b) => b.amount - a.amount);
  const overdue = invoices.map((i) => invoiceView(i, day, d, byId(cases))).filter((i) => i.status === "Forfalden");
  const monday = mondayOf(day);
  const thisWeek = hours.filter((h) => h.date >= monday && h.date <= day);
  const nextWeek = addDays(day, 7);

  return answer(client, {
    date: day,
    cases: { active: active.length, planned: caseRows("Planlagt").length, quotes: caseRows("Tilbud").length, completed: caseRows("Afsluttet").length },
    activeCases: active,
    uninvoicedWork: { total: sum(uninvoiced, (r) => r.amount), cases: uninvoiced },
    overdueInvoices: { count: overdue.length, totalInclVat: sum(overdue, (i) => i.amountInclVat), items: overdue.map(({ invoiceNumber, customer, caseNumber, amountInclVat, dueDate, overdueDays }) => ({ invoiceNumber, customer, caseNumber, amountInclVat, dueDate, overdueDays })) },
    invoices: invoiceTotals(invoices, day),
    hoursThisWeek: { from: monday, to: day, total: sum(thisWeek, (h) => h.hours), byUser: groupHours(thisWeek, (h) => h.userId, (k) => ({ employee: u.get(Number(k))?.name ?? null })).sort((a, b) => b.hours - a.hours) },
    upcomingEvents: events.filter((e) => e.start.slice(0, 10) >= day && e.start.slice(0, 10) <= nextWeek).length,
  });
}

// --- Skrivende ---

// Ordrestyring vil have postnummer og by for sig; "Vej 1, 2900 Hellerup" deles op, ellers sendes hele teksten som adresse.
export function splitAddress(address: string | null | undefined): { address?: string; zipCode?: string; city?: string } {
  if (!address?.trim()) return {};
  const match = address.trim().match(/^(.*?),?\s+(\d{4})\s+(.+)$/);
  return match ? { address: match[1]!.trim(), zipCode: match[2], city: match[3]!.trim() } : { address: address.trim() };
}

async function createCase(client: OrdrestyringApi, args: z.output<typeof createCaseSchema>): Promise<string> {
  const created = await client.createCase({
    title: args.title,
    description: args.description,
    debtorId: args.debtor_id,
    caseType: args.case_type,
    ...splitAddress(args.address),
    startDate: args.start_date,
    endDate: args.expected_end_date,
    quoteLines: args.quote_lines?.map((l) => ({ description: l.description, unit: l.unit, quantity: l.quantity, unitPrice: l.unit_price })),
  });
  const debtors = await client.debtors();
  return answer(client, { created: true, case: caseView(created, byId(debtors)), message: `Sag ${created.caseNumber} er oprettet i Ordrestyring.` });
}

async function createDebtor(client: OrdrestyringApi, args: z.output<typeof createDebtorSchema>): Promise<string> {
  const created = await client.createDebtor({ name: args.name, email: args.email, phone: args.phone, cvr: args.cvr, contactPerson: args.contact_person, ...splitAddress(args.address) });
  return answer(client, { created: true, debtor: created, message: `Kunden ${created.name} er oprettet i Ordrestyring med kundenummer ${created.debtorNumber}.` });
}

async function updateCaseStatus(client: OrdrestyringApi, args: z.output<typeof updateCaseStatusSchema>): Promise<string> {
  const updated = await client.updateCaseStatus(args.case_id, CASE_STATUSES[args.status]);
  return answer(client, { success: true, case: caseView(updated, byId(await client.debtors())) });
}

async function addCaseDocument(client: OrdrestyringApi, args: z.output<typeof addCaseDocumentSchema>): Promise<string> {
  const document = await client.addCaseDocument({ caseId: args.case_id, name: args.document_name, url: args.document_url, type: args.document_type });
  return answer(client, { success: true, document_id: document.id, document });
}

// --- Definition ---

// Ordrestyring er en personlig connector: kræver at organisationen har slået den til, og at brugeren har forbundet (evt. i demo mode).
function defineOrdrestyringTool<S extends z.ZodObject>(tool: ToolSpec<S, OrdrestyringApi>): ConnectorTool {
  return {
    ...tool,
    run: async (ctx, input) => {
      const args = tool.schema.parse(input);
      const blocked = await personalConnectorBlocked(ctx.userId, "ordrestyring");
      if (blocked) throw new Error(blocked);
      return withOrdrestyringClient(ctx.userId, (client) => tool.run(client, args));
    },
  };
}

const read = { readOnlyHint: true } as const;
const write = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const;

export const ordrestyringTools: ConnectorTool[] = [
  // Sager
  defineOrdrestyringTool({
    name: "list_ordrestyring_cases",
    description: "Viser sager i Ordrestyring.dk med sagsnummer, titel, status (fx Tilbud, Planlagt, Igangværende, Afsluttet), kunde, adresse, datoer og budget. Kan filtrere på status, kunde og søgetekst; nyeste ændringer først.",
    schema: listCasesSchema,
    annotations: read,
    run: listCases,
  }),
  defineOrdrestyringTool({
    name: "get_ordrestyring_case",
    description: "Henter én Ordrestyring-sag med kunde, tilknyttede medarbejdere, timer pr. medarbejder, materialer, fakturaer og økonomi (registreret, faktureret og budget)",
    schema: caseIdSchema,
    annotations: read,
    run: getCase,
  }),
  defineOrdrestyringTool({
    name: "search_ordrestyring_cases",
    description: "Fritekstsøgning på tværs af Ordrestyring-sager: sagsnummer, titel, beskrivelse, adresse, by og kundens navn, kontaktperson eller telefon",
    schema: searchSchema,
    annotations: read,
    run: searchCases,
  }),
  defineOrdrestyringTool({
    name: "get_ordrestyring_case_summary",
    description: "Økonomisk overblik over én Ordrestyring-sag: timer i alt (normal og overtid) pr. medarbejder, værdi af arbejdsløn og materialer, faktureret og udestående, ufaktureret arbejde samt forbrug i forhold til budget",
    schema: caseIdSchema,
    annotations: read,
    run: caseSummary,
  }),

  // Kunder
  defineOrdrestyringTool({
    name: "list_ordrestyring_customers",
    description: "Viser kunder (debitorer) i Ordrestyring.dk med kundenummer, adresse, telefon, email, CVR, kontaktperson og antal sager. Kan søge på navn, by og kundenummer.",
    schema: listCustomersSchema,
    annotations: read,
    run: listCustomers,
  }),
  defineOrdrestyringTool({
    name: "get_ordrestyring_customer",
    description: "Henter én Ordrestyring-kunde med kontaktoplysninger, kundens sager og fakturastatus (faktureret, betalt, udestående og forfaldent)",
    schema: debtorIdSchema,
    annotations: read,
    run: getCustomer,
  }),
  defineOrdrestyringTool({
    name: "search_ordrestyring_customers",
    description: "Søger Ordrestyring-kunder på navn, adresse, postnummer, by, CVR, telefon, email eller kontaktperson",
    schema: searchSchema,
    annotations: read,
    run: searchCustomers,
  }),

  // Tidsregistrering
  defineOrdrestyringTool({
    name: "list_ordrestyring_hours",
    description: "Viser tidsregistreringer i Ordrestyring.dk: dato, medarbejder, sag, timer, timetype (Normal, Overtid), timepris, beskrivelse og om de er faktureret. Kan filtrere på sag, medarbejder og periode; nyeste først.",
    schema: listHoursSchema,
    annotations: read,
    run: listHours,
  }),
  defineOrdrestyringTool({
    name: "get_ordrestyring_hours_summary",
    description: "Summerer timer fra Ordrestyring.dk pr. sag, medarbejder, uge, måned eller timetype, med overtid og værdi i kr. Kan afgrænses til en sag, en medarbejder og en periode.",
    schema: hoursSummarySchema,
    annotations: read,
    run: hoursSummary,
  }),

  // Materialer
  defineOrdrestyringTool({
    name: "list_ordrestyring_materials",
    description: "Viser materialeforbrug i Ordrestyring.dk: dato, sag, varenummer, tekst, antal, enhed, stykpris og linjetotal. Kan filtrere på sag, søgetekst og periode.",
    schema: listMaterialsSchema,
    annotations: read,
    run: listMaterials,
  }),
  defineOrdrestyringTool({
    name: "get_ordrestyring_materials_summary",
    description: "Samlet materialeomkostning pr. sag i Ordrestyring.dk (salgspris ekskl. moms), inkl. hvor meget der endnu ikke er faktureret",
    schema: materialsSummarySchema,
    annotations: read,
    run: materialsSummary,
  }),

  // Fakturaer
  defineOrdrestyringTool({
    name: "list_ordrestyring_invoices",
    description: "Viser fakturaer i Ordrestyring.dk (a conto og slutfakturaer) med kunde, sag, dato, forfaldsdato, beløb ekskl./inkl. moms og status (Udkast, Sendt, Betalt, Forfalden med antal dage). Kan filtrere på status, kunde, sag og periode.",
    schema: listInvoicesSchema,
    annotations: read,
    run: listInvoices,
  }),
  defineOrdrestyringTool({
    name: "get_ordrestyring_invoice",
    description: "Henter én Ordrestyring-faktura med alle linjer (arbejdsløn, materialer og fradrag for a conto) og betalingsstatus",
    schema: invoiceIdSchema,
    annotations: read,
    run: getInvoice,
  }),
  defineOrdrestyringTool({
    name: "get_ordrestyring_overdue_invoices",
    description: "Forfaldne fakturaer i Ordrestyring.dk, ældste først, med antal dage over forfald, beløb inkl. moms, sag og kundens kontaktoplysninger, så der kan rykkes",
    schema: overdueSchema,
    annotations: read,
    run: overdueInvoices,
  }),

  // Medarbejdere
  defineOrdrestyringTool({
    name: "list_ordrestyring_users",
    description: "Viser medarbejdere i Ordrestyring.dk med rolle (fx Mester, Svend, Lærling, Kontor), afdeling, telefon og email, samt firmaets afdelinger",
    schema: listUsersSchema,
    annotations: read,
    run: listUsers,
  }),
  defineOrdrestyringTool({
    name: "get_ordrestyring_user",
    description: "Henter én Ordrestyring-medarbejder med kontaktoplysninger, afdeling, åbne sager og timer denne uge og de seneste 30 dage",
    schema: userIdSchema,
    annotations: read,
    run: getUser,
  }),

  // Kalender
  defineOrdrestyringTool({
    name: "list_ordrestyring_calendar_events",
    description: "Viser kalenderen i Ordrestyring.dk: hvem der er på hvilken sag hvornår, besigtigelser og møder (standard: i dag og 7 dage frem). Kan filtrere på medarbejder og sag.",
    schema: listCalendarSchema,
    annotations: read,
    run: listCalendar,
  }),

  // Overblik
  defineOrdrestyringTool({
    name: "get_ordrestyring_business_overview",
    description: "Dagens overblik fra Ordrestyring.dk: igangværende sager med budgetforbrug, ufaktureret arbejde pr. sag, forfaldne og udestående fakturaer, timer denne uge pr. medarbejder og kommende kalenderbegivenheder",
    schema: emptySchema,
    annotations: read,
    run: businessOverview,
  }),

  // Skrivende (kræver bekræftelse i chatten)
  defineOrdrestyringTool({
    name: "create_ordrestyring_case",
    auditAction: "project.create",
    description:
      "Opretter en sag i Ordrestyring.dk med titel, beskrivelse, kunde (debitor-id), sagstype, adresse, start- og slutdato og evt. tilbudslinjer (summen bliver budgettet). Find eller opret kunden først med search_ordrestyring_customers / create_ordrestyring_debtor. Returnerer sagens id og sagsnummer.",
    schema: createCaseSchema,
    annotations: write,
    run: createCase,
  }),
  defineOrdrestyringTool({
    name: "create_ordrestyring_debtor",
    auditAction: "customer.create",
    description: "Opretter en kunde (debitor) i Ordrestyring.dk med navn, email, telefon, CVR, adresse og kontaktperson. Søg først med search_ordrestyring_customers, så kunden ikke oprettes to gange.",
    schema: createDebtorSchema,
    annotations: write,
    run: createDebtor,
  }),
  defineOrdrestyringTool({
    name: "update_ordrestyring_case_status",
    auditAction: "project.update",
    description: "Skifter status på en Ordrestyring-sag: quote (Tilbud), planned (Planlagt), in_progress (Igangværende), completed (Afsluttet) eller cancelled (Annulleret)",
    schema: updateCaseStatusSchema,
    annotations: { ...write, idempotentHint: true },
    run: updateCaseStatus,
  }),
  defineOrdrestyringTool({
    name: "add_ordrestyring_case_document",
    auditAction: "document.create",
    description: "Tilknytter et dokument (link) til en Ordrestyring-sag, fx tilbuddets PDF, en tegning eller et billede",
    schema: addCaseDocumentSchema,
    annotations: write,
    run: addCaseDocument,
  }),
];

// --- Bekræftelseskortet i chatten (api/chat-tools.ts): samme form som e-Regnskabs ---

export const ORDRESTYRING_CONFIRM_TOOLS = ["create_ordrestyring_case", "create_ordrestyring_debtor", "update_ordrestyring_case_status", "add_ordrestyring_case_document"] as const;
export type OrdrestyringConfirmTool = (typeof ORDRESTYRING_CONFIRM_TOOLS)[number];

export interface OrdrestyringConfirmDetails {
  title: string;
  confirmLabel: string;
  rows: [string, string][];
  body: string | null;
  demo: boolean;
}

const kr = (n: number) => `${new Intl.NumberFormat("da-DK", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n)} kr.`;
const rows = (pairs: [string, unknown][]): [string, string][] => pairs.filter(([, v]) => v !== undefined && v !== null && v !== "").map(([k, v]) => [k, String(v)]);

export async function ordrestyringConfirmDetails(userId: string, name: OrdrestyringConfirmTool, input: unknown): Promise<OrdrestyringConfirmDetails | unknown> {
  const client = await getOrdrestyringClient(userId).catch(() => null);
  const demo = client?.demo ?? false;
  const card = (title: string, confirmLabel: string, pairs: [string, unknown][], body: string | null = null): OrdrestyringConfirmDetails => ({ title, confirmLabel, rows: rows(pairs), body, demo });
  // Navnet på kunden eller sagen, så kortet ikke kun viser numre; et id, hvis opslaget fejler.
  const lookup = async <T>(load: () => Promise<T | undefined | null>, show: (value: T) => string, fallback: string) => {
    try {
      const value = client ? await load() : null;
      return value ? show(value) : fallback;
    } catch (err) {
      logWarning("Ordrestyring: opslag til bekræftelseskortet fejlede", err);
      return fallback;
    }
  };
  const debtor = (debtorId: number) => lookup(async () => (await client!.debtors()).find((d) => d.id === debtorId), (d) => `${d.name} (kunde ${d.debtorNumber})`, `Kunde ${debtorId}`);
  const caseName = (caseId: number) => lookup(() => client!.caseById(caseId), (c) => `${c.caseNumber} · ${c.title}`, `Sag ${caseId}`);

  switch (name) {
    case "create_ordrestyring_case": {
      const p = createCaseSchema.safeParse(input);
      if (!p.success) return input;
      const c = p.data;
      const lines = c.quote_lines ?? [];
      return card(
        "Opret sag i Ordrestyring?",
        "Opret sag",
        [["Titel", c.title], ["Kunde", c.debtor_id ? await debtor(c.debtor_id) : undefined], ["Sagstype", c.case_type], ["Adresse", c.address], ["Periode", [c.start_date, c.expected_end_date].filter(Boolean).join(" – ")], ["Budget ekskl. moms", lines.length ? kr(lines.reduce((s, l) => s + l.quantity * l.unit_price, 0)) : undefined]],
        [c.description, ...lines.map((l) => `${l.quantity} ${l.unit} ${l.description} à ${kr(l.unit_price)}`)].filter(Boolean).join("\n") || null,
      );
    }
    case "create_ordrestyring_debtor": {
      const p = createDebtorSchema.safeParse(input);
      if (!p.success) return input;
      const d = p.data;
      return card("Opret kunde i Ordrestyring?", "Opret kunde", [["Navn", d.name], ["CVR", d.cvr], ["Kontaktperson", d.contact_person], ["Email", d.email], ["Telefon", d.phone], ["Adresse", d.address]]);
    }
    case "update_ordrestyring_case_status": {
      const p = updateCaseStatusSchema.safeParse(input);
      if (!p.success) return input;
      return card("Skift status på sagen i Ordrestyring?", "Skift status", [["Sag", await caseName(p.data.case_id)], ["Ny status", CASE_STATUSES[p.data.status]]]);
    }
    case "add_ordrestyring_case_document": {
      const p = addCaseDocumentSchema.safeParse(input);
      if (!p.success) return input;
      return card("Tilknyt dokument til sagen i Ordrestyring?", "Tilknyt dokument", [["Sag", await caseName(p.data.case_id)], ["Dokument", p.data.document_name], ["Type", p.data.document_type], ["Link", p.data.document_url]]);
    }
  }
}

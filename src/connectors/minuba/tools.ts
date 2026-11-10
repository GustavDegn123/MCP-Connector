import * as z from "zod/v4";
import { personalConnectorBlocked } from "../../db/users.js";
import { addDays, byId, daysBetween, inPeriod, isoWeek, matches, mondayOf, paged, round2, sum, today } from "../../lib/listing.js";
import type { ConnectorTool, ToolSpec } from "../../tools/types.js";
import { withMinubaApi } from "./auth.js";
import {
  MINUBA_ORDER_STATES,
  type MinubaActivity,
  type MinubaApi,
  type MinubaBudgetLine,
  type MinubaCalculationLine,
  type MinubaCustomer,
  type MinubaExpenseLine,
  type MinubaInvoice,
  type MinubaOrder,
  type MinubaTimesheetEntry,
  type MinubaUser,
} from "./types.js";

// Minuba-tools: ordrer (sager og tilbud), kunder, tidsregistrering, udgiftslinjer (timer og materialer), fakturaer,
// ekstraarbejde, kalkulation, leverandørfakturaer, medarbejdere og et samlet overblik. Alle tools læser kun. Klienten giver
// hele lister (client.ts følger offset/limit), og filtrering, søgning og summering sker her, så demo mode (mock-data.ts) og
// live svarer ens. Beløb er i DKK ekskl. moms, medmindre feltet siger inkl.

const MAX_ITEMS = 100;
const DEMO_NOTE = "Demo mode: eksempeldata fra en fiktiv VVS-virksomhed. Intet er hentet fra Minuba.";

export const STATE_LABELS: Record<string, string> = {
  proposalDraft: "Tilbudskladde",
  proposal: "Tilbud",
  orderDraft: "Ordrekladde",
  new: "Ny",
  started: "I gang",
  delayed: "Forsinket",
  completed: "Udført",
  closed: "Afsluttet",
  rejected: "Afvist",
};
const ACTIVE_STATES = ["started", "delayed"];
const PROPOSAL_STATES = ["proposalDraft", "proposal"];

const id = (what: string) => z.number().int().min(1).describe(what);
const date = (what: string) => z.iso.date().optional().describe(`${what} (YYYY-MM-DD)`);
const search = z.string().trim().min(1).max(200).optional().describe("Fritekstsøgning (alle ord skal indgå, delvist match)");
const query = z.string().trim().min(1).max(200).describe("Søgetekst; alle ord skal indgå (delvist match)");
const period = { fromDate: date("Fra dato"), toDate: date("Til dato") };
const page = {
  limit: z.number().int().min(1).max(MAX_ITEMS).default(25).describe(`Antal rækker (højst ${MAX_ITEMS})`),
  offset: z.number().int().min(0).default(0).describe("Spring så mange rækker over (brug nextOffset fra forrige svar)"),
};
const orderId = (what: string) => id(`${what} (fra list_minuba_orders)`);

// --- Schemas ---

export const emptySchema = z.object({});

export const listOrdersSchema = z.object({
  state: z
    .enum(MINUBA_ORDER_STATES)
    .optional()
    .describe("Kun ordrer i denne fase: proposalDraft (tilbudskladde), proposal (tilbud), orderDraft, new (ny), started (i gang), delayed (forsinket), completed (udført), closed (afsluttet) eller rejected (afvist)"),
  clientId: id("Kun ordrer for denne kunde (list_minuba_clients)").optional(),
  search: search.describe("Søg i ordrenummer og titel"),
  ...page,
});

export const orderIdSchema = z.object({ orderId: orderId("Ordrens id") });
export const searchSchema = z.object({ query, limit: page.limit });

export const listClientsSchema = z.object({ search: search.describe("Søg i navn, by og kundenummer"), ...page });
export const clientIdSchema = z.object({ clientId: id("Kundens id (fra list_minuba_clients)") });

export const listTimesheetSchema = z.object({
  orderId: orderId("Kun timer på denne ordre").optional(),
  userId: id("Kun denne medarbejders timer (list_minuba_users)").optional(),
  approved: z.boolean().optional().describe("true: kun godkendte timer; false: kun ikke-godkendte"),
  ...period,
  ...page,
});

const TIMESHEET_GROUPS = ["order", "user", "week", "month", "wageType"] as const;

export const timesheetSummarySchema = z.object({
  groupBy: z.enum(TIMESHEET_GROUPS).default("user").describe("Summér pr. ordre (order), medarbejder (user), uge (week), måned (month) eller lønart (wageType)"),
  orderId: orderId("Kun timer på denne ordre").optional(),
  userId: id("Kun denne medarbejders timer").optional(),
  ...period,
});

export const listExpenseLinesSchema = z.object({
  orderId: orderId("Kun udgiftslinjer på denne ordre").optional(),
  type: z.enum(["work", "material"]).optional().describe("work: arbejdstimer; material: materialer"),
  search: search.describe("Søg i tekst og materialenummer"),
  ...period,
  ...page,
});

export const expenseSummarySchema = z.object({ orderId: orderId("Kun denne ordre").optional(), ...period });

const INVOICE_STATUSES = ["Kladde", "Godkendt", "Eksporteret", "Betalt", "Forfalden"] as const;

export const listInvoicesSchema = z.object({
  status: z.enum(INVOICE_STATUSES).optional().describe("Kun fakturaer med denne status; Godkendt og Eksporteret er dem, der endnu ikke er forfaldne"),
  clientId: id("Kun fakturaer til denne kunde").optional(),
  orderId: orderId("Kun fakturaer på denne ordre").optional(),
  ...period,
  ...page,
});

export const invoiceIdSchema = z.object({ invoiceId: id("Fakturaens id (fra list_minuba_invoices)") });
export const overdueSchema = z.object({ minDaysOverdue: z.number().int().min(1).max(3650).optional().describe("Kun fakturaer, der er mindst så mange dage over forfald") });

export const listActivitiesSchema = z.object({
  orderId: orderId("Kun ekstraarbejde på denne ordre").optional(),
  status: z.string().trim().min(1).max(50).optional().describe("Kun aktiviteter med denne status, fx Registreret, Godkendt af kunde eller Faktureret"),
  ...period,
});

export const listSupplierInvoicesSchema = z.object({
  supplier: search.describe("Søg i leverandørens navn, fx Brødrene Dahl, Sanistål eller Ahlsell"),
  status: z.string().trim().min(1).max(50).optional().describe("Kun fakturaer med denne status, fx Afventer godkendelse eller Godkendt"),
  orderId: orderId("Kun leverandørfakturaer på denne ordre").optional(),
  ...period,
});

export const listUsersSchema = z.object({ departmentId: id("Kun medarbejdere i denne afdeling").optional(), search: search.describe("Søg i navn, email og rolle") });

// --- Hjælpere ---

const salesValue = (l: MinubaExpenseLine) => l.quantity * l.salesPrice;
const costValue = (l: MinubaExpenseLine) => l.quantity * l.costPrice;

// Godkendte og eksporterede fakturaer efter forfaldsdatoen er forfaldne.
function invoiceStatus(invoice: MinubaInvoice, day: string): { status: string; overdueDays: number | null } {
  if (["Godkendt", "Eksporteret"].includes(invoice.status) && invoice.dueDate < day) return { status: "Forfalden", overdueDays: daysBetween(invoice.dueDate, day) };
  return { status: invoice.status, overdueDays: null };
}

// Lister afkortes; demo-svar siger, at det er eksempeldata.
function answer(client: MinubaApi, value: unknown): string {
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
  throw new Error(`${what} findes ikke i Minuba.`);
}

// --- Visninger ---

function orderView(o: MinubaOrder, customers: Map<number, MinubaCustomer>) {
  return {
    id: o.id,
    orderNumber: o.orderNumber,
    title: o.title,
    state: o.state,
    stateLabel: STATE_LABELS[o.state] ?? o.state,
    priceBasis: o.priceBasis,
    client: o.clientId ? (customers.get(o.clientId)?.name ?? null) : null,
    clientId: o.clientId,
    address: [o.address, [o.zipCode, o.city].filter(Boolean).join(" ")].filter(Boolean).join(", ") || null,
    startDate: o.startDate,
    endDate: o.endDate,
    fixedPrice: o.fixedPrice,
    updatedAt: o.updatedAt,
  };
}

function invoiceView(i: MinubaInvoice, day: string, customers: Map<number, MinubaCustomer>, orders: Map<number, MinubaOrder>) {
  const { lines: _lines, ...rest } = i;
  return { ...rest, ...invoiceStatus(i, day), client: customers.get(i.clientId)?.name ?? null, orderNumber: i.orderId ? (orders.get(i.orderId)?.orderNumber ?? null) : null };
}

// Fakturaer, der ikke er kladder, tæller som faktureret.
function invoiceTotals(invoices: MinubaInvoice[], day: string) {
  const sent = invoices.filter((i) => i.status !== "Kladde");
  const unpaid = sent.filter((i) => i.status !== "Betalt");
  return {
    invoicedExclVat: sum(sent, (i) => i.amountExclVat),
    paidInclVat: sum(sent.filter((i) => i.status === "Betalt"), (i) => i.amountInclVat),
    outstandingInclVat: sum(unpaid, (i) => i.amountInclVat),
    overdueInclVat: sum(unpaid.filter((i) => invoiceStatus(i, day).status === "Forfalden"), (i) => i.amountInclVat),
    draftsExclVat: sum(invoices.filter((i) => i.status === "Kladde"), (i) => i.amountExclVat),
  };
}

interface OrderData {
  timesheet: MinubaTimesheetEntry[];
  lines: MinubaExpenseLine[];
  invoices: MinubaInvoice[];
  activities: MinubaActivity[];
  calculation: MinubaCalculationLine[];
  budget: MinubaBudgetLine[];
}

// Forventet omsætning følger prisgrundlaget: forbruget (EXPENSELINES), kalkulationen (CALCULATION) eller den faste pris
// (FIXEDPRICE/ENTERPRISE), plus ekstraarbejde.
function expectedRevenue(o: MinubaOrder, d: OrderData, registered: number, extra: number): number {
  if (o.priceBasis === "EXPENSELINES") return registered;
  if (o.priceBasis === "CALCULATION") return round2(sum(d.calculation, (c) => c.quantity * c.salesPrice) + extra);
  return round2((o.fixedPrice ?? 0) + extra);
}

// Registreret forbrug, dækningsbidrag, ekstraarbejde, kalkulation, budget og fakturering for én ordre.
function orderEconomics(o: MinubaOrder, d: OrderData, day: string) {
  const work = d.lines.filter((l) => l.type === "work");
  const materials = d.lines.filter((l) => l.type === "material");
  const registeredSales = sum(d.lines, salesValue);
  const registeredCost = sum(d.lines, costValue);
  const extra = sum(d.activities, (a) => a.amountExclVat);
  const budget = sum(d.budget, (b) => b.amount);
  const totals = invoiceTotals(d.invoices, day);
  const finalInvoiced = d.invoices.some((i) => i.type === "Slutfaktura" && i.status !== "Kladde");
  const revenue = expectedRevenue(o, d, registeredSales, extra);
  return {
    hours: sum(d.timesheet, (t) => t.hours),
    unapprovedHours: sum(d.timesheet.filter((t) => !t.approved), (t) => t.hours),
    labour: { sales: sum(work, salesValue), cost: sum(work, costValue) },
    materials: { sales: sum(materials, salesValue), cost: sum(materials, costValue) },
    registeredSales,
    registeredCost,
    contributionMargin: round2(registeredSales - registeredCost),
    contributionMarginPct: registeredSales ? Math.round(((registeredSales - registeredCost) / registeredSales) * 1000) / 10 : null,
    extraWork: { count: d.activities.length, amount: extra },
    calculationSales: sum(d.calculation, (c) => c.quantity * c.salesPrice),
    budget: budget || null,
    budgetUsedPct: budget ? Math.round((registeredSales / budget) * 1000) / 10 : null,
    expectedRevenue: revenue,
    ...totals,
    // Udført arbejde (salgsværdi), der endnu ikke er faktureret; 0 når slutfakturaen er sendt.
    workNotInvoiced: finalInvoiced ? 0 : round2(Math.max(0, Math.min(registeredSales, revenue || registeredSales) - totals.invoicedExclVat)),
  };
}

async function loadAll(client: MinubaApi) {
  const [orders, customers, timesheet, lines, invoices, activities, calculation, budget, users] = await Promise.all([
    client.orders(),
    client.customers(),
    client.timesheetEntries(),
    client.expenseLines(),
    client.invoices(),
    client.activities(),
    client.calculationLines(),
    client.budgetLines(),
    client.users(),
  ]);
  const forOrder = (orderId: number): OrderData => ({
    timesheet: timesheet.filter((t) => t.orderId === orderId),
    lines: lines.filter((l) => l.orderId === orderId),
    invoices: invoices.filter((i) => i.orderId === orderId),
    activities: activities.filter((a) => a.orderId === orderId),
    calculation: calculation.filter((c) => c.orderId === orderId),
    budget: budget.filter((b) => b.orderId === orderId),
  });
  return { orders, customers, timesheet, lines, invoices, activities, users, forOrder };
}

function groupTimesheet(entries: MinubaTimesheetEntry[], key: (t: MinubaTimesheetEntry) => string | number, label: (k: string) => Record<string, unknown>) {
  const groups = new Map<string, MinubaTimesheetEntry[]>();
  for (const t of entries) {
    const k = String(key(t));
    groups.set(k, [...(groups.get(k) ?? []), t]);
  }
  return [...groups.entries()].map(([k, items]) => ({
    ...label(k),
    hours: sum(items, (t) => t.hours),
    overtimeHours: sum(items.filter((t) => t.wageType === "Overtid"), (t) => t.hours),
    unapprovedHours: sum(items.filter((t) => !t.approved), (t) => t.hours),
    entries: items.length,
  }));
}

const userLabel = (users: Map<number, MinubaUser>) => (k: string) => ({ userId: Number(k), employee: users.get(Number(k))?.name ?? null, role: users.get(Number(k))?.role ?? null });

// --- Implementationer ---

async function listOrders(client: MinubaApi, args: z.output<typeof listOrdersSchema>): Promise<string> {
  const [orders, customers] = await Promise.all([client.orders(), client.customers()]);
  const c = byId(customers);
  const found = orders.filter((o) => (!args.state || o.state === args.state) && (!args.clientId || o.clientId === args.clientId) && matches([o.orderNumber, o.title], args.search));
  return answer(client, paged(found.map((o) => orderView(o, c)), args));
}

async function getOrder(client: MinubaApi, { orderId }: z.output<typeof orderIdSchema>): Promise<string> {
  const o = (await client.orderById(orderId)) ?? notFound(`Ordren med id ${orderId}`);
  const all = await loadAll(client);
  const day = today();
  const c = byId(all.customers);
  const u = byId(all.users);
  const d = all.forOrder(orderId);
  return answer(client, {
    ...orderView(o, c),
    description: o.description,
    client: o.clientId ? (c.get(o.clientId) ?? null) : null,
    responsible: o.responsibleUserId ? (u.get(o.responsibleUserId)?.name ?? null) : null,
    users: o.userIds.map((userId) => ({ id: userId, name: u.get(userId)?.name ?? null, role: u.get(userId)?.role ?? null })),
    economics: orderEconomics(o, d, day),
    hoursByUser: groupTimesheet(d.timesheet, (t) => t.userId, userLabel(u)),
    materials: d.lines.filter((l) => l.type === "material").map((l) => ({ ...l, total: round2(salesValue(l)) })),
    extraWork: d.activities,
    invoices: d.invoices.map((i) => invoiceView(i, day, c, byId([o]))),
  });
}

async function searchOrders(client: MinubaApi, args: z.output<typeof searchSchema>): Promise<string> {
  const [orders, customers] = await Promise.all([client.orders(), client.customers()]);
  const c = byId(customers);
  const found = orders.filter((o) => {
    const customer = o.clientId ? c.get(o.clientId) : undefined;
    return matches([o.orderNumber, o.title, o.description, o.state, STATE_LABELS[o.state], o.address, o.zipCode, o.city, customer?.name, customer?.contactPerson, customer?.phone], args.query);
  });
  return answer(client, paged(found.map((o) => orderView(o, c)), { limit: args.limit, offset: 0 }));
}

async function orderSummary(client: MinubaApi, { orderId }: z.output<typeof orderIdSchema>): Promise<string> {
  const o = (await client.orderById(orderId)) ?? notFound(`Ordren med id ${orderId}`);
  const all = await loadAll(client);
  const d = all.forOrder(orderId);
  return answer(client, {
    order: orderView(o, byId(all.customers)),
    ...orderEconomics(o, d, today()),
    hoursByUser: groupTimesheet(d.timesheet, (t) => t.userId, userLabel(byId(all.users))),
    lastRegistration: d.timesheet.map((t) => t.date).sort().at(-1) ?? null,
  });
}

const customerFields = (c: MinubaCustomer) => [c.clientNumber, c.name, c.address, c.zipCode, c.city, c.cvr, c.phone, c.email, c.contactPerson];

async function listClients(client: MinubaApi, args: z.output<typeof listClientsSchema>): Promise<string> {
  const [customers, orders] = await Promise.all([client.customers(), client.orders()]);
  const found = customers.filter((c) => matches([c.clientNumber, c.name, c.zipCode, c.city], args.search)).map((c) => ({ ...c, orders: orders.filter((o) => o.clientId === c.id).length }));
  return answer(client, paged(found, args));
}

async function getClient(client: MinubaApi, { clientId }: z.output<typeof clientIdSchema>): Promise<string> {
  const [customers, orders, invoices] = await Promise.all([client.customers(), client.orders(), client.invoices()]);
  const customer = customers.find((c) => c.id === clientId) ?? notFound(`Kunden med id ${clientId}`);
  const day = today();
  const c = byId(customers);
  const own = invoices.filter((i) => i.clientId === clientId);
  return answer(client, {
    ...customer,
    orders: orders.filter((o) => o.clientId === clientId).map((o) => orderView(o, c)),
    invoices: invoiceTotals(own, day),
    unpaidInvoices: own.filter((i) => ["Godkendt", "Eksporteret"].includes(i.status)).map((i) => invoiceView(i, day, c, byId(orders))),
  });
}

async function searchClients(client: MinubaApi, args: z.output<typeof searchSchema>): Promise<string> {
  const customers = await client.customers();
  return answer(client, paged(customers.filter((c) => matches(customerFields(c), args.query)), { limit: args.limit, offset: 0 }));
}

function filterTimesheet(entries: MinubaTimesheetEntry[], args: { orderId?: number; userId?: number; approved?: boolean; fromDate?: string; toDate?: string }) {
  return entries.filter((t) => (!args.orderId || t.orderId === args.orderId) && (!args.userId || t.userId === args.userId) && (args.approved === undefined || t.approved === args.approved) && inPeriod(t.date, args));
}

async function listTimesheet(client: MinubaApi, args: z.output<typeof listTimesheetSchema>): Promise<string> {
  const [entries, users, orders] = await Promise.all([client.timesheetEntries(), client.users(), client.orders()]);
  const u = byId(users);
  const o = byId(orders);
  const found = filterTimesheet(entries, args).sort((a, b) => b.date.localeCompare(a.date));
  const rows = found.map((t) => ({ ...t, employee: u.get(t.userId)?.name ?? null, orderNumber: o.get(t.orderId)?.orderNumber ?? null }));
  return answer(client, { totalHours: sum(found, (t) => t.hours), ...paged(rows, args) });
}

async function timesheetSummary(client: MinubaApi, args: z.output<typeof timesheetSummarySchema>): Promise<string> {
  const [entries, users, orders] = await Promise.all([client.timesheetEntries(), client.users(), client.orders()]);
  const found = filterTimesheet(entries, args);
  const u = byId(users);
  const o = byId(orders);
  const groupings = {
    order: [(t: MinubaTimesheetEntry) => t.orderId, (k: string) => ({ orderId: Number(k), orderNumber: o.get(Number(k))?.orderNumber ?? null, title: o.get(Number(k))?.title ?? null })],
    user: [(t: MinubaTimesheetEntry) => t.userId, userLabel(u)],
    week: [(t: MinubaTimesheetEntry) => isoWeek(t.date), (k: string) => ({ week: k })],
    month: [(t: MinubaTimesheetEntry) => t.date.slice(0, 7), (k: string) => ({ month: k })],
    wageType: [(t: MinubaTimesheetEntry) => t.wageType, (k: string) => ({ wageType: k })],
  } as const;
  const [key, label] = groupings[args.groupBy];
  const groups = groupTimesheet(found, key, label);
  const periodKey = (g: Record<string, unknown>) => String(g.week ?? g.month);
  if (args.groupBy === "week" || args.groupBy === "month") groups.sort((a, b) => periodKey(a).localeCompare(periodKey(b)));
  else groups.sort((a, b) => b.hours - a.hours);
  return answer(client, { groupBy: args.groupBy, period: { fromDate: args.fromDate ?? null, toDate: args.toDate ?? null }, totalHours: sum(found, (t) => t.hours), groups });
}

function filterLines(lines: MinubaExpenseLine[], args: { orderId?: number; type?: string; search?: string; fromDate?: string; toDate?: string }) {
  return lines.filter((l) => (!args.orderId || l.orderId === args.orderId) && (!args.type || l.type === args.type) && inPeriod(l.date, args) && matches([l.description, l.materialNo], args.search));
}

async function listExpenseLines(client: MinubaApi, args: z.output<typeof listExpenseLinesSchema>): Promise<string> {
  const [lines, orders] = await Promise.all([client.expenseLines(), client.orders()]);
  const o = byId(orders);
  const found = filterLines(lines, args).sort((a, b) => b.date.localeCompare(a.date));
  const rows = found.map((l) => ({ ...l, orderNumber: o.get(l.orderId)?.orderNumber ?? null, totalSales: round2(salesValue(l)), totalCost: round2(costValue(l)) }));
  return answer(client, { totalSales: sum(found, salesValue), totalCost: sum(found, costValue), ...paged(rows, args) });
}

async function expenseSummary(client: MinubaApi, args: z.output<typeof expenseSummarySchema>): Promise<string> {
  const [lines, orders] = await Promise.all([client.expenseLines(), client.orders()]);
  const found = filterLines(lines, args);
  const perOrder = orders
    .map((o) => {
      const own = found.filter((l) => l.orderId === o.id);
      const work = own.filter((l) => l.type === "work");
      const materials = own.filter((l) => l.type === "material");
      const sales = sum(own, salesValue);
      const cost = sum(own, costValue);
      return {
        orderId: o.id,
        orderNumber: o.orderNumber,
        title: o.title,
        lines: own.length,
        hours: sum(work, (l) => l.quantity),
        labourSales: sum(work, salesValue),
        materialSales: sum(materials, salesValue),
        sales,
        cost,
        contributionMargin: round2(sales - cost),
        uninvoicedSales: sum(own.filter((l) => !l.invoiced), salesValue),
      };
    })
    .filter((row) => row.lines > 0)
    .sort((a, b) => b.sales - a.sales);
  const sales = sum(found, salesValue);
  const cost = sum(found, costValue);
  return answer(client, { sales, cost, contributionMargin: round2(sales - cost), uninvoicedSales: sum(found.filter((l) => !l.invoiced), salesValue), orders: perOrder });
}

async function listInvoices(client: MinubaApi, args: z.output<typeof listInvoicesSchema>): Promise<string> {
  const [invoices, customers, orders] = await Promise.all([client.invoices(), client.customers(), client.orders()]);
  const day = today();
  const c = byId(customers);
  const o = byId(orders);
  const found = invoices
    .map((i) => invoiceView(i, day, c, o))
    .filter((i) => (!args.status || i.status === args.status) && (!args.clientId || i.clientId === args.clientId) && (!args.orderId || i.orderId === args.orderId) && inPeriod(i.date, args))
    .sort((a, b) => b.date.localeCompare(a.date));
  return answer(client, { totalInclVat: sum(found, (i) => i.amountInclVat), ...paged(found, args) });
}

async function getInvoice(client: MinubaApi, { invoiceId }: z.output<typeof invoiceIdSchema>): Promise<string> {
  const invoice = (await client.invoiceById(invoiceId)) ?? notFound(`Fakturaen med id ${invoiceId}`);
  const [customers, orders] = await Promise.all([client.customers(), client.orders()]);
  return answer(client, { ...invoiceView(invoice, today(), byId(customers), byId(orders)), lines: invoice.lines });
}

async function overdueInvoices(client: MinubaApi, { minDaysOverdue }: z.output<typeof overdueSchema>): Promise<string> {
  const [invoices, customers, orders] = await Promise.all([client.invoices(), client.customers(), client.orders()]);
  const day = today();
  const c = byId(customers);
  const o = byId(orders);
  const overdue = invoices
    .map((i) => invoiceView(i, day, c, o))
    .filter((i) => i.status === "Forfalden" && (i.overdueDays ?? 0) >= (minDaysOverdue ?? 1))
    .sort((a, b) => (b.overdueDays ?? 0) - (a.overdueDays ?? 0))
    // Kontaktoplysningerne, så der kan rykkes med det samme.
    .map((i) => {
      const customer = c.get(i.clientId);
      return { ...i, contact: { phone: customer?.phone ?? null, email: customer?.email ?? null, contactPerson: customer?.contactPerson ?? null } };
    });
  return answer(client, { date: day, count: overdue.length, totalInclVat: sum(overdue, (i) => i.amountInclVat), items: overdue });
}

async function listActivities(client: MinubaApi, args: z.output<typeof listActivitiesSchema>): Promise<string> {
  const [activities, orders, customers, lines] = await Promise.all([client.activities(), client.orders(), client.customers(), client.expenseLines()]);
  const o = byId(orders);
  const c = byId(customers);
  const status = args.status?.toLowerCase();
  const found = activities
    .filter((a) => (!args.orderId || a.orderId === args.orderId) && (!status || a.status.toLowerCase() === status) && inPeriod(a.date, args))
    .sort((a, b) => b.date.localeCompare(a.date))
    .map((a) => {
      const order = o.get(a.orderId);
      const own = lines.filter((l) => l.activityId === a.id);
      return {
        ...a,
        orderNumber: order?.orderNumber ?? null,
        orderTitle: order?.title ?? null,
        client: order?.clientId ? (c.get(order.clientId)?.name ?? null) : null,
        hours: sum(own.filter((l) => l.type === "work"), (l) => l.quantity),
        contributionMargin: round2(sum(own, salesValue) - sum(own, costValue)),
      };
    });
  return answer(client, { count: found.length, totalExclVat: sum(found, (a) => a.amountExclVat), byStatus: Object.fromEntries([...new Set(found.map((a) => a.status))].map((s) => [s, sum(found.filter((a) => a.status === s), (a) => a.amountExclVat)])), items: found });
}

async function getCalculation(client: MinubaApi, { orderId }: z.output<typeof orderIdSchema>): Promise<string> {
  const o = (await client.orderById(orderId)) ?? notFound(`Ordren med id ${orderId}`);
  const [calculation, budget, types, lines, customers] = await Promise.all([client.calculationLines(), client.budgetLines(), client.budgetLineTypes(), client.expenseLines(), client.customers()]);
  const calc = calculation.filter((c) => c.orderId === orderId);
  const registered = lines.filter((l) => l.orderId === orderId);
  const t = byId(types);
  const byType = (["work", "material", "subcontractor"] as const)
    .map((type) => {
      const own = calc.filter((c) => c.type === type);
      // Underleverandører registreres som materialer i forbruget.
      const used = registered.filter((l) => l.type === (type === "work" ? "work" : "material"));
      return { type, lines: own.length, cost: sum(own, (c) => c.quantity * c.costPrice), sales: sum(own, (c) => c.quantity * c.salesPrice), ...(type === "subcontractor" ? {} : { registeredSales: sum(used, salesValue) }) };
    })
    .filter((row) => row.lines > 0);
  const sales = sum(calc, (c) => c.quantity * c.salesPrice);
  const cost = sum(calc, (c) => c.quantity * c.costPrice);
  return answer(client, {
    order: orderView(o, byId(customers)),
    lines: calc.map((c) => ({ ...c, totalCost: round2(c.quantity * c.costPrice), totalSales: round2(c.quantity * c.salesPrice) })),
    totals: { cost, sales, contributionMargin: round2(sales - cost), contributionMarginPct: sales ? Math.round(((sales - cost) / sales) * 1000) / 10 : null, salesInclVat: round2(sales * 1.25) },
    byType,
    budget: budget.filter((b) => b.orderId === orderId).map((b) => ({ ...b, type: t.get(b.budgetLineTypeId)?.name ?? null })),
  });
}

async function listSupplierInvoices(client: MinubaApi, args: z.output<typeof listSupplierInvoicesSchema>): Promise<string> {
  const [invoices, orders] = await Promise.all([client.supplierInvoices(), client.orders()]);
  const o = byId(orders);
  const status = args.status?.toLowerCase();
  const found = invoices
    .filter((i) => matches([i.supplierName], args.supplier) && (!status || i.status.toLowerCase() === status) && (!args.orderId || i.orderId === args.orderId) && inPeriod(i.date, args))
    .sort((a, b) => b.date.localeCompare(a.date))
    .map((i) => ({ ...i, orderNumber: i.orderId ? (o.get(i.orderId)?.orderNumber ?? null) : null }));
  const suppliers = [...new Set(found.map((i) => i.supplierName))].map((name) => ({ supplier: name, count: found.filter((i) => i.supplierName === name).length, totalExclVat: sum(found.filter((i) => i.supplierName === name), (i) => i.amountExclVat) }));
  return answer(client, { count: found.length, totalExclVat: sum(found, (i) => i.amountExclVat), suppliers, items: found.slice(0, MAX_ITEMS) });
}

async function listUsers(client: MinubaApi, args: z.output<typeof listUsersSchema>): Promise<string> {
  const [users, departments] = await Promise.all([client.users(), client.departments()]);
  const dep = byId(departments);
  const found = users.filter((u) => (!args.departmentId || u.departmentId === args.departmentId) && matches([u.name, u.email, u.role], args.search));
  return answer(client, { departments, items: found.map((u) => ({ ...u, department: u.departmentId ? (dep.get(u.departmentId)?.name ?? null) : null })) });
}

async function businessOverview(client: MinubaApi): Promise<string> {
  const [all, supplierInvoices, calculation] = await Promise.all([loadAll(client), client.supplierInvoices(), client.calculationLines()]);
  const day = today();
  const c = byId(all.customers);
  const u = byId(all.users);
  const o = byId(all.orders);
  const countState = (states: string[]) => all.orders.filter((x) => states.includes(x.state)).length;

  const economics = all.orders.map((order) => ({ order, e: orderEconomics(order, all.forOrder(order.id), day) }));
  const active = economics
    .filter(({ order }) => ACTIVE_STATES.includes(order.state))
    .map(({ order, e }) => ({ ...orderView(order, c), budgetUsedPct: e.budgetUsedPct, contributionMarginPct: e.contributionMarginPct, extraWork: e.extraWork.amount, workNotInvoiced: e.workNotInvoiced }));
  const notInvoiced = economics
    .filter(({ order }) => !["closed", "rejected", ...PROPOSAL_STATES].includes(order.state))
    .map(({ order, e }) => ({ orderNumber: order.orderNumber, title: order.title, stateLabel: STATE_LABELS[order.state] ?? order.state, amount: e.workNotInvoiced }))
    .filter((row) => row.amount > 0)
    .sort((a, b) => b.amount - a.amount);
  const overdue = all.invoices.map((i) => invoiceView(i, day, c, o)).filter((i) => i.status === "Forfalden");
  const registeredSales = sum(all.lines, salesValue);
  const extraWork = sum(all.activities, (a) => a.amountExclVat);
  const monday = mondayOf(day);
  const thisWeek = all.timesheet.filter((t) => t.date >= monday && t.date <= day);
  const proposals = all.orders.filter((x) => PROPOSAL_STATES.includes(x.state));
  const awaitingApproval = supplierInvoices.filter((i) => i.status === "Afventer godkendelse");

  return answer(client, {
    date: day,
    orders: { proposals: proposals.length, new: countState(["orderDraft", "new"]), active: active.length, delayed: countState(["delayed"]), completed: countState(["completed"]), closed: countState(["closed"]) },
    activeOrders: active,
    openProposals: { count: proposals.length, salesExclVat: sum(calculation.filter((l) => proposals.some((p) => p.id === l.orderId)), (l) => l.quantity * l.salesPrice) },
    workNotInvoiced: { total: sum(notInvoiced, (r) => r.amount), orders: notInvoiced },
    overdueInvoices: { count: overdue.length, totalInclVat: sum(overdue, (i) => i.amountInclVat), items: overdue.map(({ invoiceNumber, client: name, orderNumber, amountInclVat, dueDate, overdueDays }) => ({ invoiceNumber, client: name, orderNumber, amountInclVat, dueDate, overdueDays })) },
    invoices: invoiceTotals(all.invoices, day),
    extraWork: { count: all.activities.length, amount: extraWork, shareOfRegisteredPct: registeredSales ? Math.round((extraWork / registeredSales) * 1000) / 10 : null, awaitingCustomerApproval: all.activities.filter((a) => a.status === "Registreret").length },
    hoursThisWeek: { from: monday, to: day, total: sum(thisWeek, (t) => t.hours), unapproved: sum(thisWeek.filter((t) => !t.approved), (t) => t.hours), byUser: groupTimesheet(thisWeek, (t) => t.userId, userLabel(u)).sort((a, b) => b.hours - a.hours) },
    supplierInvoicesAwaitingApproval: { count: awaitingApproval.length, totalExclVat: sum(awaitingApproval, (i) => i.amountExclVat) },
    upcomingStarts: all.orders.filter((x) => x.startDate && x.startDate > day && x.startDate <= addDays(day, 14)).map((x) => orderView(x, c)),
  });
}

// --- Definition ---

// Minuba er en personlig connector: kræver at organisationen har slået den til, og at brugeren har forbundet (evt. i demo mode).
function defineMinubaTool<S extends z.ZodObject>(tool: ToolSpec<S, MinubaApi>): ConnectorTool {
  return {
    ...tool,
    run: async (ctx, input) => {
      const args = tool.schema.parse(input);
      const blocked = await personalConnectorBlocked(ctx.userId, "minuba");
      if (blocked) throw new Error(blocked);
      return withMinubaApi(ctx.userId, (client) => tool.run(client, args));
    },
  };
}

const read = { readOnlyHint: true } as const;

export const minubaTools: ConnectorTool[] = [
  // Ordrer
  defineMinubaTool({
    name: "list_minuba_orders",
    description: "Viser ordrer og tilbud i Minuba med ordrenummer, titel, fase (fx tilbud, i gang, forsinket, udført, afsluttet), prisgrundlag, kunde, adresse og datoer. Kan filtrere på fase, kunde og søgetekst.",
    schema: listOrdersSchema,
    annotations: read,
    run: listOrders,
  }),
  defineMinubaTool({
    name: "get_minuba_order",
    description: "Henter én Minuba-ordre med kunde, ansvarlig, medarbejdere, timer pr. medarbejder, materialer, ekstraarbejde, fakturaer og økonomi (forbrug, dækningsbidrag, budget og fakturering)",
    schema: orderIdSchema,
    annotations: read,
    run: getOrder,
  }),
  defineMinubaTool({
    name: "search_minuba_orders",
    description: "Fritekstsøgning på tværs af Minuba-ordrer: ordrenummer, titel, beskrivelse, fase, adresse, by og kundens navn, kontaktperson eller telefon",
    schema: searchSchema,
    annotations: read,
    run: searchOrders,
  }),
  defineMinubaTool({
    name: "get_minuba_order_summary",
    description: "Økonomisk overblik over én Minuba-ordre: timer (og ikke-godkendte timer), arbejdsløn og materialer til kost- og salgspris, dækningsbidrag, ekstraarbejde, kalkulation, budgetforbrug, faktureret og ufaktureret arbejde",
    schema: orderIdSchema,
    annotations: read,
    run: orderSummary,
  }),

  // Kunder
  defineMinubaTool({
    name: "list_minuba_clients",
    description: "Viser kunder i Minuba med kundenummer, type (privat/erhverv), adresse, telefon, email, CVR, kontaktperson og antal ordrer. Kan søge på navn, by og kundenummer.",
    schema: listClientsSchema,
    annotations: read,
    run: listClients,
  }),
  defineMinubaTool({
    name: "get_minuba_client",
    description: "Henter én Minuba-kunde med kontaktoplysninger, kundens ordrer og fakturastatus (faktureret, betalt, udestående og forfaldent)",
    schema: clientIdSchema,
    annotations: read,
    run: getClient,
  }),
  defineMinubaTool({
    name: "search_minuba_clients",
    description: "Søger Minuba-kunder på navn, adresse, postnummer, by, CVR, telefon, email eller kontaktperson",
    schema: searchSchema,
    annotations: read,
    run: searchClients,
  }),

  // Tidsregistrering
  defineMinubaTool({
    name: "list_minuba_timesheet_entries",
    description: "Viser tidsregistreringer i Minuba: dato, medarbejder, ordre, timer, lønart (Normal, Overtid), beskrivelse og om timesedlen er godkendt. Kan filtrere på ordre, medarbejder, godkendelse og periode; nyeste først.",
    schema: listTimesheetSchema,
    annotations: read,
    run: listTimesheet,
  }),
  defineMinubaTool({
    name: "get_minuba_timesheet_summary",
    description: "Summerer timer fra Minuba pr. ordre, medarbejder, uge, måned eller lønart, med overtid og ikke-godkendte timer. Kan afgrænses til en ordre, en medarbejder og en periode.",
    schema: timesheetSummarySchema,
    annotations: read,
    run: timesheetSummary,
  }),

  // Udgifter
  defineMinubaTool({
    name: "list_minuba_expense_lines",
    description: "Viser udgiftslinjer i Minuba (arbejdstimer og materialer) med dato, ordre, tekst, materialenummer, antal, enhed, kost- og salgspris, og om linjen er faktureret. Kan filtrere på ordre, type, søgetekst og periode.",
    schema: listExpenseLinesSchema,
    annotations: read,
    run: listExpenseLines,
  }),
  defineMinubaTool({
    name: "get_minuba_expense_summary",
    description: "Samlede udgifter pr. ordre i Minuba: timer, arbejdsløn og materialer til salgspris, kostpris, dækningsbidrag og hvor meget der endnu ikke er faktureret",
    schema: expenseSummarySchema,
    annotations: read,
    run: expenseSummary,
  }),

  // Fakturaer
  defineMinubaTool({
    name: "list_minuba_invoices",
    description: "Viser fakturaer i Minuba (a conto og slutfakturaer) med kunde, ordre, dato, forfaldsdato, beløb ekskl./inkl. moms og status (Kladde, Godkendt, Eksporteret, Betalt, Forfalden med antal dage). Kan filtrere på status, kunde, ordre og periode.",
    schema: listInvoicesSchema,
    annotations: read,
    run: listInvoices,
  }),
  defineMinubaTool({
    name: "get_minuba_invoice",
    description: "Henter én Minuba-faktura med alle linjer (arbejdsløn, materialer, ekstraarbejde og fradrag for a conto) og betalingsstatus",
    schema: invoiceIdSchema,
    annotations: read,
    run: getInvoice,
  }),
  defineMinubaTool({
    name: "get_minuba_overdue_invoices",
    description: "Forfaldne fakturaer i Minuba, ældste først, med antal dage over forfald, beløb inkl. moms, ordre og kundens kontaktoplysninger, så der kan rykkes",
    schema: overdueSchema,
    annotations: read,
    run: overdueInvoices,
  }),

  // Ekstraarbejde
  defineMinubaTool({
    name: "list_minuba_activities",
    description: "Viser ekstraarbejde (aktiviteter) i Minuba: arbejde ud over aftalen, fx en skjult rørskade, med ordre, kunde, status (Registreret, Godkendt af kunde, Faktureret), timer, beløb og dækningsbidrag. Kan filtrere på ordre, status og periode.",
    schema: listActivitiesSchema,
    annotations: read,
    run: listActivities,
  }),

  // Kalkulation
  defineMinubaTool({
    name: "get_minuba_calculation",
    description: "Henter kalkulationen (tilbudsberegningen) for en Minuba-ordre: linjer med antal, kost- og salgspris, totaler og dækningsbidrag pr. type (arbejdsløn, materialer, underleverandør), budgetlinjer og registreret forbrug til sammenligning",
    schema: orderIdSchema,
    annotations: read,
    run: getCalculation,
  }),

  // Leverandører
  defineMinubaTool({
    name: "list_minuba_supplier_invoices",
    description: "Viser leverandørfakturaer i Minuba (fx Brødrene Dahl, Sanistål, Ahlsell) med ordre, dato, forfaldsdato, beløb og status (Afventer godkendelse, Godkendt), samt totaler pr. leverandør. Kan filtrere på leverandør, status, ordre og periode.",
    schema: listSupplierInvoicesSchema,
    annotations: read,
    run: listSupplierInvoices,
  }),

  // Medarbejdere
  defineMinubaTool({
    name: "list_minuba_users",
    description: "Viser medarbejdere i Minuba med rolle (fx Mester, Svend, Lærling, Kontor), afdeling, telefon og email, samt firmaets afdelinger",
    schema: listUsersSchema,
    annotations: read,
    run: listUsers,
  }),

  // Overblik
  defineMinubaTool({
    name: "get_minuba_business_overview",
    description: "Dagens overblik fra Minuba: ordrer pr. fase, igangværende ordrer med budgetforbrug og dækningsbidrag, åbne tilbud, ufaktureret arbejde, forfaldne fakturaer, ekstraarbejdets andel af omsætningen, timer denne uge, leverandørfakturaer til godkendelse og kommende opstarter",
    schema: emptySchema,
    annotations: read,
    run: businessOverview,
  }),
];

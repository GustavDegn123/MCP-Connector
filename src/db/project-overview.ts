import { getCustomer, getCustomers } from "./customers.js";
import { getInvoicingByProject, getProjectInvoices, invoicingTotals, type ProjectInvoicing } from "./project-invoices.js";
import { quoteActuals, round } from "./project-stats.js";
import { getFollowupLog, type FollowupLogEntry } from "./quote-followups.js";
import { type ExternalRef, getProject, getProjectExternalRefs, getProjects, type Project } from "./projects.js";
import { logWarning } from "../lib/log.js";
import { actualLineTotal, estimatedLineTotal, type QuoteItem } from "./quote-items.js";
import { getAllQuotesWithItems, getQuotes, getQuoteWithItems, quotedPrice, representativeQuote, type QuoteWithItems } from "./quotes.js";
import { invoiceState, today, type SyncedInvoice } from "./sync.js";

// Sager til Sager- og Rapporter-modulerne (api/projects.ts): oversigt med kunde, tilbudspris og faktiske tal,
// og én sag med alle tilbud, linjeposter og koblede fakturaer. Alle opslag filtrerer på org_id. Beløb i DKK.

// Statusgrupperne i oversigten: "ny" dækker sager, hvor arbejdet ikke er gået i gang (ny, tilbud sendt, accepteret).
export const STATUS_GROUPS = {
  ny: ["ny", "tilbud_sendt", "accepteret"],
  i_gang: ["i_gang"],
  afsluttet: ["afsluttet"],
  annulleret: ["annulleret"],
} as const satisfies Record<string, readonly string[]>;
export type StatusGroup = keyof typeof STATUS_GROUPS;

export function statusGroup(status: string): StatusGroup {
  return (Object.keys(STATUS_GROUPS) as StatusGroup[]).find((group) => (STATUS_GROUPS[group] as readonly string[]).includes(status)) ?? "ny";
}

export interface ProjectOverview {
  id: string;
  title: string;
  address: string | null;
  type: string | null;
  squareMeters: number | null;
  status: string;
  statusGroup: StatusGroup;
  deadline: string | null;
  createdAt: string;
  completedAt: string | null;
  customer: { id: string; name: string } | null;
  // Sagens repræsentative tilbud (seneste accepterede, ellers højeste version).
  quote: { id: string; version: number; status: string; amount: number } | null;
  quoteCount: number;
  // Faktiske tal mod estimatet for linjerne med faktiske tal; null uden faktiske tal.
  actuals: { estimatedCost: number; actualCost: number; deviationPct: number | null } | null;
  // Kostbudgettet for hele tilbuddet: estimeret omkostning for alle linjer (total), faktisk omkostning på linjerne med
  // faktiske tal (spent) og den estimerede omkostning for de samme linjer (started). null uden tilbud med et estimat.
  budget: { total: number; spent: number; started: number } | null;
  // Koblede fakturaer i DKK inkl. moms; null uden fakturaer, der tæller med.
  invoicing: ProjectInvoicing | null;
  // Hvor sagen kom fra (manual, inbox, import), og sagen i et eksternt sagssystem, hvis den er oprettet der.
  source: Project["source"];
  externalRef: ExternalRef | null;
}

// Koblingerne kræver migration 024; fejler opslaget, vises sagerne uden dem.
function externalRefs(orgId: string, projectIds?: string[]): Promise<Map<string, ExternalRef>> {
  return getProjectExternalRefs(orgId, projectIds).catch((err) => {
    logWarning("Sagernes eksterne koblinger kunne ikke hentes", err);
    return new Map<string, ExternalRef>();
  });
}

function costBudget(quote: QuoteWithItems): ProjectOverview["budget"] {
  const total = quote.items.reduce((sum, item) => sum + estimatedLineTotal(item), 0);
  if (total <= 0) return null;
  const started = quote.items.filter((item) => actualLineTotal(item) !== null);
  return {
    total: round(total),
    spent: round(started.reduce((sum, item) => sum + (actualLineTotal(item) ?? 0), 0)),
    started: round(started.reduce((sum, item) => sum + estimatedLineTotal(item), 0)),
  };
}

function overview(project: Project, quotes: QuoteWithItems[], customerName: string | undefined, invoicing: ProjectInvoicing | null, externalRef: ExternalRef | null = null): ProjectOverview {
  const quote = representativeQuote(quotes);
  const actuals = quote ? quoteActuals(quote) : null;
  return {
    id: project.id,
    title: project.title,
    address: project.address,
    type: project.type,
    squareMeters: project.squareMeters,
    status: project.status,
    statusGroup: statusGroup(project.status),
    deadline: project.deadline,
    createdAt: project.createdAt,
    completedAt: project.completedAt,
    customer: project.customerId && customerName ? { id: project.customerId, name: customerName } : null,
    quote: quote ? { id: quote.quote.id, version: quote.quote.version, status: quote.quote.status, amount: round(quotedPrice(quote)) } : null,
    quoteCount: quotes.length,
    actuals: actuals ? { estimatedCost: round(actuals.estimatedCost), actualCost: round(actuals.actualCost), deviationPct: actuals.deviationPct } : null,
    budget: quote ? costBudget(quote) : null,
    invoicing,
    source: project.source,
    externalRef,
  };
}

// Alle organisationens sager, nyeste først (et fast antal opslag uanset antal sager).
export async function listProjectOverviews(orgId: string): Promise<ProjectOverview[]> {
  const [projects, quotes, customers, invoicing, refs] = await Promise.all([
    getProjects(orgId),
    getAllQuotesWithItems(orgId),
    getCustomers(orgId),
    getInvoicingByProject(orgId),
    externalRefs(orgId),
  ]);
  const quotesByProject = new Map<string, QuoteWithItems[]>();
  for (const q of quotes) quotesByProject.set(q.quote.projectId, [...(quotesByProject.get(q.quote.projectId) ?? []), q]);
  const customerNames = new Map(customers.map((c) => [c.id, c.name]));
  return projects.map((p) => overview(p, quotesByProject.get(p.id) ?? [], p.customerId ? customerNames.get(p.customerId) : undefined, invoicing.get(p.id) ?? null, refs.get(p.id) ?? null));
}

function lineJson(item: QuoteItem) {
  const estimated = estimatedLineTotal(item);
  const actual = actualLineTotal(item);
  return {
    id: item.id,
    description: item.description,
    trade: item.trade,
    estimatedHours: item.estimatedHours,
    hourlyRate: item.hourlyRate,
    estimatedMaterials: item.estimatedMaterials,
    estimatedCost: round(estimated),
    actualHours: item.actualHours,
    actualMaterials: item.actualMaterials,
    actualCost: actual === null ? null : round(actual),
    deviationPct: actual === null || estimated <= 0 ? null : round(((actual - estimated) / estimated) * 100, 1),
  };
}

// Projektets historik til detaljevisningen, bygget af tidsstempler, der allerede findes. Der er ingen log over
// statusskift, så kun afslutningen (completed_at) kan vises af dem.
export type TimelineKind = "created" | "quote_created" | "quote_sent" | "quote_accepted" | "followup" | "invoice" | "invoice_paid" | "completed" | "external_case";
export interface TimelineEvent {
  at: string;
  kind: TimelineKind;
  source?: string;
  quoteVersion?: number;
  followupNumber?: number;
  invoiceNumber?: string | null;
  amount?: number | null;
  // Fakturaens regnskabssystem (dinero, economic) eller sagssystemet for external_case.
  system?: string;
  caseNumber?: string | null;
}

// Nyeste først; hændelser på samme tidspunkt beholder den logiske rækkefølge (oprettet før sendt osv.).
export function projectTimeline(project: Project, quotes: QuoteWithItems[], followups: FollowupLogEntry[], invoices: SyncedInvoice[], externalRef: ExternalRef | null = null): TimelineEvent[] {
  const events: TimelineEvent[] = [{ at: project.createdAt, kind: "created", source: project.source }];
  const versions = new Map(quotes.map((q) => [q.quote.id, q.quote.version]));
  for (const { quote } of quotes) {
    events.push({ at: quote.createdAt, kind: "quote_created", quoteVersion: quote.version });
    if (quote.sentAt) events.push({ at: quote.sentAt, kind: "quote_sent", quoteVersion: quote.version });
    if (quote.acceptedAt) events.push({ at: quote.acceptedAt, kind: "quote_accepted", quoteVersion: quote.version });
  }
  for (const f of followups) events.push({ at: f.sentAt, kind: "followup", quoteVersion: versions.get(f.quoteId), followupNumber: f.followupNumber });
  for (const invoice of invoices) {
    if (invoice.invoiceDate) events.push({ at: invoice.invoiceDate, kind: "invoice", invoiceNumber: invoice.invoiceNumber ?? null, amount: invoice.amount ?? null, system: invoice.source });
    if (invoice.paidDate) events.push({ at: invoice.paidDate, kind: "invoice_paid", invoiceNumber: invoice.invoiceNumber ?? null, amount: invoice.amount ?? null, system: invoice.source });
  }
  if (externalRef?.syncedAt) events.push({ at: externalRef.syncedAt, kind: "external_case", system: externalRef.system, caseNumber: externalRef.caseNumber });
  if (project.completedAt) events.push({ at: project.completedAt, kind: "completed" });
  // Datoer uden klokkeslæt (fakturaer) sorteres som midt på dagen.
  const time = (at: string) => new Date(/^\d{4}-\d{2}-\d{2}$/.test(at) ? `${at}T12:00:00Z` : at).getTime();
  return events
    .map((event, index) => ({ event, index }))
    .filter(({ event }) => event.at && !Number.isNaN(time(event.at)))
    .sort((a, b) => time(b.event.at) - time(a.event.at) || b.index - a.index)
    .map(({ event }) => event);
}

// Én sag med kunde, alle tilbud (nyeste version først) med linjeposter og koblede fakturaer; null hvis sagen ikke findes i orgen.
export async function getProjectDetail(orgId: string, projectId: string) {
  const project = await getProject(orgId, projectId);
  if (!project) return null;
  const [customer, quoteRows, invoices, refs] = await Promise.all([
    project.customerId ? getCustomer(orgId, project.customerId) : Promise.resolve(null),
    getQuotes(orgId, { projectId }),
    getProjectInvoices(orgId, projectId),
    externalRefs(orgId, [projectId]),
  ]);
  const externalRef = refs.get(projectId) ?? null;
  const quotes = (await Promise.all(quoteRows.map((q) => getQuoteWithItems(orgId, q.id))))
    .filter((q): q is QuoteWithItems => q !== null)
    .sort((a, b) => b.quote.version - a.quote.version);
  const representative = representativeQuote(quotes);
  const now = today();
  // Opfølgningsloggen kræver migration 021; mangler den, vises historikken uden opfølgninger.
  const followups = await getFollowupLog(orgId, quotes.map((q) => q.quote.id)).catch((err) => {
    console.warn("Opfølgninger til projektets historik kunne ikke hentes:", err instanceof Error ? err.message : err);
    return [];
  });
  return {
    ...overview(project, quotes, customer?.name, invoicingTotals(invoices.map((i) => i.invoice), now), externalRef),
    notes: project.notes,
    customer: customer
      ? { id: customer.id, name: customer.name, contactPerson: customer.contactPerson, email: customer.email, phone: customer.phone, address: customer.address }
      : null,
    quotes: quotes.map((q) => ({
      id: q.quote.id,
      version: q.quote.version,
      status: q.quote.status,
      createdAt: q.quote.createdAt,
      sentAt: q.quote.sentAt,
      acceptedAt: q.quote.acceptedAt,
      notes: q.quote.notes,
      amount: round(quotedPrice(q)),
      isRepresentative: q === representative,
      totals: { estimatedHours: round(q.totals.estimatedHours), materials: round(q.totals.estimatedMaterials), lines: round(q.totals.estimatedTotal) },
      actuals: quoteActuals(q),
      items: q.items.map(lineJson),
    })),
    invoices: invoices.map(({ invoice, customerName, linkedBy }) => ({
      id: invoice.id,
      source: invoice.source,
      number: invoice.invoiceNumber,
      customer: customerName,
      amount: invoice.amount,
      currency: invoice.currency,
      status: invoiceState(invoice, now),
      invoiceDate: invoice.invoiceDate,
      dueDate: invoice.dueDate ?? null,
      paidDate: invoice.paidDate ?? null,
      linkedBy,
    })),
    timeline: projectTimeline(project, quotes, followups, invoices.map((i) => i.invoice), externalRef),
  };
}

import { normalizeCustomerName } from "../lib/parse.js";
import { getCustomers } from "./customers.js";
import { IMPORTED_QUOTE_NOTE } from "./project-import.js";
import { getProject, getProjects, type Project } from "./projects.js";
import { getQuotesWithItemsForProjects, quotedPrice, representativeQuote, type QuoteWithItems } from "./quotes.js";
import { constructionDb } from "./supabase.js";
import { round } from "./project-stats.js";
import { getSyncedContacts, getSyncedInvoices, getSyncedInvoicesByIds, invoiceState, today, type SyncedContact, type SyncedInvoice } from "./sync.js";

// Kobling mellem sager og synkroniserede fakturaer (construction.project_invoice_links, migration 016).
// En sag med status i_gang eller afsluttet uden nogen koblet faktura regnes som ufaktureret arbejde.
// Importerede sager er historik, der er faktureret uden for platformen, og tæller hverken som ufaktureret eller i auto-koblingen.
// Serveren bruger service-nøglen, så alle opslag filtrerer på org_id, og både sag og faktura skal tilhøre organisationen.

export type LinkedBy = "manual" | "auto";

// Sager, hvor der er (eller har været) arbejde at fakturere.
export const UNBILLED_STATUSES: readonly string[] = ["i_gang", "afsluttet"];

export interface ProjectInvoiceLink {
  id: string;
  projectId: string;
  invoiceId: string;
  linkedBy: string;
  createdAt: string;
}

export interface InvoiceWithCustomer {
  invoice: SyncedInvoice;
  customerName: string | null;
}

export interface UnbilledProject {
  project: Project;
  customerName: string | null;
  // Tilbudsprisen i DKK fra sagens repræsentative tilbud; null uden tilbud.
  quotedAmount: number | null;
  // null for sager i gang (ingen afslutningsdato).
  daysSinceCompleted: number | null;
}

// Koblede fakturaer for én sag. Beløb i DKK inkl. moms (som fakturaerne synkroniseres); kladder og fakturaer i
// andre valutaer tæller ikke med. outstanding er sendt men ikke betalt, overdue den del af det, der er forfaldent.
export interface ProjectInvoicing {
  invoiceCount: number;
  invoiced: number;
  paid: number;
  outstanding: number;
  overdue: number;
}

export interface AutoLinkPlan {
  links: { project: Project; invoice: InvoiceWithCustomer }[];
  // Kunder med fakturaer, der matcher flere sager uden entydigt beløbsmatch; dem kobles der ikke automatisk til.
  ambiguousCustomers: string[];
}

const LINK_COLUMNS = "id, project_id, invoice_id, linked_by, created_at";
const PAGE = 1000;
const DAY_MS = 86_400_000;

function toLink(row: any): ProjectInvoiceLink {
  return { id: row.id, projectId: row.project_id, invoiceId: row.invoice_id, linkedBy: row.linked_by ?? "manual", createdAt: row.created_at };
}

async function getLinks(orgId: string, filter: { projectId?: string } = {}): Promise<ProjectInvoiceLink[]> {
  const links: ProjectInvoiceLink[] = [];
  for (let from = 0; ; from += PAGE) {
    let query = constructionDb().from("project_invoice_links").select(LINK_COLUMNS).eq("org_id", orgId);
    if (filter.projectId) query = query.eq("project_id", filter.projectId);
    const { data, error } = await query.order("created_at", { ascending: true }).order("id").range(from, from + PAGE - 1);
    if (error) throw new Error(`Kunne ikke hente koblinger mellem sager og fakturaer: ${error.message}`);
    links.push(...(data ?? []).map(toLink));
    if ((data ?? []).length < PAGE) return links;
  }
}

// Eksisterende koblinger springes over (UNIQUE(project_id, invoice_id)); returnerer antallet af nye.
async function insertLinks(orgId: string, pairs: { projectId: string; invoiceId: string }[], linkedBy: LinkedBy): Promise<number> {
  if (!pairs.length) return 0;
  const rows = pairs.map((p) => ({ org_id: orgId, project_id: p.projectId, invoice_id: p.invoiceId, linked_by: linkedBy }));
  const { data, error } = await constructionDb()
    .from("project_invoice_links")
    .upsert(rows, { onConflict: "project_id,invoice_id", ignoreDuplicates: true })
    .select("id");
  if (error) throw new Error(`Kunne ikke koble fakturaer til sager: ${error.message}`);
  return (data ?? []).length;
}

const contactKey = (source: string, externalId: string) => `${source}:${externalId}`;

function withCustomers(invoices: SyncedInvoice[], contacts: SyncedContact[]): InvoiceWithCustomer[] {
  const names = new Map(contacts.map((c) => [contactKey(c.source, c.externalId), c.name]));
  return invoices.map((invoice) => ({
    invoice,
    customerName: invoice.contactExternalId ? (names.get(contactKey(invoice.source, invoice.contactExternalId)) ?? null) : null,
  }));
}

// Én faktura med kundenavn; null hvis den ikke findes i organisationen.
export async function getInvoiceWithCustomer(orgId: string, invoiceId: string): Promise<InvoiceWithCustomer | null> {
  const [invoice] = await getSyncedInvoicesByIds(orgId, [invoiceId]);
  if (!invoice) return null;
  return withCustomers([invoice], await getSyncedContacts(orgId, invoice.source))[0]!;
}

// true hvis koblingen er ny, false hvis den fandtes i forvejen.
export async function linkInvoiceToProject(orgId: string, projectId: string, invoiceId: string, linkedBy: LinkedBy = "manual"): Promise<boolean> {
  if (!(await getProject(orgId, projectId))) throw new Error("Sagen findes ikke i organisationen.");
  if (!(await getSyncedInvoicesByIds(orgId, [invoiceId])).length) throw new Error("Fakturaen findes ikke i organisationen.");
  return (await insertLinks(orgId, [{ projectId, invoiceId }], linkedBy)) > 0;
}

// Sagens koblede fakturaer med kundenavn, nyeste først. Kaster, hvis sagen ikke findes i organisationen.
export async function getProjectInvoices(orgId: string, projectId: string): Promise<(InvoiceWithCustomer & { linkedBy: string })[]> {
  if (!(await getProject(orgId, projectId))) throw new Error("Sagen findes ikke i organisationen.");
  const links = await getLinks(orgId, { projectId });
  const [invoices, contacts] = await Promise.all([getSyncedInvoicesByIds(orgId, links.map((l) => l.invoiceId)), getSyncedContacts(orgId)]);
  const linkedBy = new Map(links.map((l) => [l.invoiceId, l.linkedBy]));
  return withCustomers(invoices, contacts)
    .map((i) => ({ ...i, linkedBy: linkedBy.get(i.invoice.id) ?? "manual" }))
    .sort((a, b) => (b.invoice.invoiceDate ?? "").localeCompare(a.invoice.invoiceDate ?? ""));
}

// null, hvis ingen af fakturaerne tæller med (ingen koblede, kun kladder eller andre valutaer).
export function invoicingTotals(invoices: SyncedInvoice[], now = today()): ProjectInvoicing | null {
  const totals = { invoiceCount: 0, invoiced: 0, paid: 0, outstanding: 0, overdue: 0 };
  for (const invoice of invoices) {
    const state = invoiceState(invoice, now);
    if (state === "draft" || (invoice.currency ?? "DKK") !== "DKK") continue;
    const amount = invoice.amount ?? 0;
    totals.invoiceCount += 1;
    totals.invoiced += amount;
    if (state === "paid") totals.paid += amount;
    else totals.outstanding += amount;
    if (state === "overdue") totals.overdue += amount;
  }
  if (!totals.invoiceCount) return null;
  return { ...totals, invoiced: round(totals.invoiced), paid: round(totals.paid), outstanding: round(totals.outstanding), overdue: round(totals.overdue) };
}

// Fakturering pr. sag for hele organisationen (to opslag plus fakturaerne i portioner, så id-listen holder sig kort).
export async function getInvoicingByProject(orgId: string): Promise<Map<string, ProjectInvoicing>> {
  const links = await getLinks(orgId);
  const ids = [...new Set(links.map((l) => l.invoiceId))];
  const invoices = new Map<string, SyncedInvoice>();
  for (let i = 0; i < ids.length; i += 200) {
    for (const invoice of await getSyncedInvoicesByIds(orgId, ids.slice(i, i + 200))) invoices.set(invoice.id, invoice);
  }
  const byProject = new Map<string, SyncedInvoice[]>();
  for (const link of links) {
    const invoice = invoices.get(link.invoiceId);
    if (invoice) byProject.set(link.projectId, [...(byProject.get(link.projectId) ?? []), invoice]);
  }
  const now = today();
  const result = new Map<string, ProjectInvoicing>();
  for (const [projectId, projectInvoices] of byProject) {
    const totals = invoicingTotals(projectInvoices, now);
    if (totals) result.set(projectId, totals);
  }
  return result;
}

// Sager i gang eller afsluttede uden koblet faktura, med deres repræsentative tilbud; importerede sager er udeladt.
async function unlinkedWorkProjects(orgId: string): Promise<{ project: Project; quote: QuoteWithItems | undefined }[]> {
  const [projects, links] = await Promise.all([getProjects(orgId), getLinks(orgId)]);
  const linked = new Set(links.map((l) => l.projectId));
  const candidates = projects.filter((p) => UNBILLED_STATUSES.includes(p.status) && !linked.has(p.id));
  const quotesByProject = new Map<string, QuoteWithItems[]>();
  for (const q of await getQuotesWithItemsForProjects(orgId, candidates.map((p) => p.id))) {
    quotesByProject.set(q.quote.projectId, [...(quotesByProject.get(q.quote.projectId) ?? []), q]);
  }
  return candidates
    .map((project) => ({ project, quote: representativeQuote(quotesByProject.get(project.id) ?? []) }))
    .filter(({ quote }) => quote?.quote.notes !== IMPORTED_QUOTE_NOTE);
}

// Ældste først: afsluttede efter afslutningsdato, sager i gang efter oprettelse.
export async function getUnbilledProjects(orgId: string): Promise<UnbilledProject[]> {
  const [rows, customers] = await Promise.all([unlinkedWorkProjects(orgId), getCustomers(orgId)]);
  const customerNames = new Map(customers.map((c) => [c.id, c.name]));
  const now = Date.now();
  return rows
    .map(({ project, quote }) => ({
      project,
      customerName: project.customerId ? (customerNames.get(project.customerId) ?? null) : null,
      quotedAmount: quote ? quotedPrice(quote) : null,
      daysSinceCompleted: project.completedAt ? Math.floor((now - new Date(project.completedAt).getTime()) / DAY_MS) : null,
    }))
    .sort((a, b) => (a.project.completedAt ?? a.project.createdAt).localeCompare(b.project.completedAt ?? b.project.createdAt));
}

// Synkroniserede fakturaer, der ikke er koblet til nogen sag, nyeste først.
export async function getUnlinkedInvoices(orgId: string): Promise<InvoiceWithCustomer[]> {
  const [invoices, contacts, links] = await Promise.all([getSyncedInvoices(orgId), getSyncedContacts(orgId), getLinks(orgId)]);
  const linked = new Set(links.map((l) => l.invoiceId));
  return withCustomers(invoices.filter((i) => !linked.has(i.id)), contacts);
}

// Fakturabeløb er inkl. moms; tilbudspriser er ekskl.
const VAT_FACTOR = 1.25;
// Afrunding i regnskabssystemet.
const AMOUNT_TOLERANCE_DKK = 1;

// Forslag til automatiske koblinger. En ukoblet faktura kan høre til en ufaktureret sag, når kundenavnet matcher, og fakturaen er
// dateret på eller efter sagens oprettelse. Er der én sådan sag, kobles den; er der flere, kobles kun den ene, hvis tilbudspris
// inkl. moms svarer til fakturabeløbet. Ellers springes kunden over. Kladder springes over, da de kan ændres eller slettes.
export async function planAutoLinks(orgId: string): Promise<AutoLinkPlan> {
  const [rows, customers, invoices] = await Promise.all([unlinkedWorkProjects(orgId), getCustomers(orgId), getUnlinkedInvoices(orgId)]);
  const customerNames = new Map(customers.map((c) => [c.id, c.name]));

  const projectsByName = new Map<string, { project: Project; priceInclVat: number | null }[]>();
  for (const { project, quote } of rows) {
    const name = project.customerId ? customerNames.get(project.customerId) : undefined;
    const key = name ? normalizeCustomerName(name) : "";
    const candidate = { project, priceInclVat: quote ? quotedPrice(quote) * VAT_FACTOR : null };
    if (key) projectsByName.set(key, [...(projectsByName.get(key) ?? []), candidate]);
  }

  const plan: AutoLinkPlan = { links: [], ambiguousCustomers: [] };
  const ambiguous = new Set<string>();
  for (const invoice of invoices) {
    if (!invoice.customerName || invoice.invoice.status === "Draft") continue;
    const invoiceDate = invoice.invoice.invoiceDate ?? "";
    const candidates = (projectsByName.get(normalizeCustomerName(invoice.customerName)) ?? []).filter((c) => invoiceDate >= c.project.createdAt.slice(0, 10));
    const amount = invoice.invoice.currency === "DKK" ? invoice.invoice.amount : null;
    const byAmount =
      candidates.length > 1 && amount != null
        ? candidates.filter((c) => c.priceInclVat !== null && Math.abs(c.priceInclVat - amount) <= AMOUNT_TOLERANCE_DKK)
        : [];
    const match = candidates.length === 1 ? candidates[0] : byAmount.length === 1 ? byAmount[0] : undefined;
    if (match) plan.links.push({ project: match.project, invoice });
    else if (candidates.length > 1) ambiguous.add(invoice.customerName.trim());
  }
  plan.ambiguousCustomers = [...ambiguous].sort();
  return plan;
}

// Kører planAutoLinks og gemmer koblingerne med linked_by 'auto'. linked er antallet af nye koblinger.
export async function autoLinkInvoices(orgId: string): Promise<{ linked: number; ambiguousCustomers: string[] }> {
  const plan = await planAutoLinks(orgId);
  const linked = await insertLinks(orgId, plan.links.map((l) => ({ projectId: l.project.id, invoiceId: l.invoice.invoice.id })), "auto");
  return { linked, ambiguousCustomers: plan.ambiguousCustomers };
}

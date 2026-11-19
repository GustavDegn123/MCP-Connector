import { getProject } from "./projects.js";
import { estimatedLineTotal, getQuoteItems, itemColumns, QUOTE_ITEM_COLUMNS, type QuoteItem, toQuoteItem, withSourceFallback } from "./quote-items.js";
import { constructionDb } from "./supabase.js";

// Tilbud (construction.quotes) på en sag. Hvert nyt tilbud på samme sag får version + 1. Serveren bruger service-nøglen,
// så adgang tjekkes her: alle opslag filtrerer på org_id. Alle beløb i DKK; total_amount holdes i sync af quote-items.ts.

// Tabellen har ingen check-constraint; platformen bruger disse værdier ("udkast" er tabellens default).
export const QUOTE_STATUSES = ["udkast", "sendt", "accepteret", "afvist"] as const;
export type QuoteStatus = (typeof QUOTE_STATUSES)[number];

export interface Quote {
  id: string;
  orgId: string;
  projectId: string;
  version: number;
  totalAmount: number | null;
  status: string;
  sentAt: string | null;
  acceptedAt: string | null;
  notes: string | null;
  createdAt: string;
}

export interface QuoteInput {
  projectId: string;
  status?: QuoteStatus;
  notes?: string | null;
  // Brugerens email (eller postkassens ejer for salgsagenten): tilbuddet tæller i brugerens månedlige tilbud (services/tier-gating.ts).
  createdBy?: string | null;
}

export interface QuoteUpdate {
  status?: QuoteStatus;
  notes?: string | null;
}

export interface QuoteFilter {
  projectId?: string;
  status?: QuoteStatus;
}

export interface QuoteTotals {
  estimatedHours: number;
  estimatedLabor: number;
  estimatedMaterials: number;
  estimatedTotal: number;
}

export interface QuoteWithItems {
  quote: Quote;
  items: QuoteItem[];
  totals: QuoteTotals;
}

const COLUMNS = "id, org_id, project_id, version, total_amount, status, sent_at, accepted_at, notes, created_at";

function toQuote(row: any): Quote {
  return {
    id: row.id,
    orgId: row.org_id,
    projectId: row.project_id,
    version: row.version ?? 1,
    totalAmount: row.total_amount === null || row.total_amount === undefined ? null : Number(row.total_amount),
    status: row.status ?? "udkast",
    sentAt: row.sent_at,
    acceptedAt: row.accepted_at,
    notes: row.notes,
    createdAt: row.created_at,
  };
}

// Statusskift stempler sent_at/accepted_at første gang.
function statusTimestamps(status: QuoteStatus | undefined, current?: Pick<Quote, "sentAt" | "acceptedAt">): Record<string, string> {
  const now = new Date().toISOString();
  const row: Record<string, string> = {};
  if ((status === "sendt" || status === "accepteret") && !current?.sentAt) row.sent_at = now;
  if (status === "accepteret" && !current?.acceptedAt) row.accepted_at = now;
  return row;
}

export function quoteTotals(items: QuoteItem[]): QuoteTotals {
  const estimatedHours = items.reduce((sum, item) => sum + (item.estimatedHours ?? 0), 0);
  const estimatedLabor = items.reduce((sum, item) => sum + (item.estimatedHours ?? 0) * (item.hourlyRate ?? 0), 0);
  const estimatedMaterials = items.reduce((sum, item) => sum + (item.estimatedMaterials ?? 0), 0);
  return { estimatedHours, estimatedLabor, estimatedMaterials, estimatedTotal: items.reduce((sum, item) => sum + estimatedLineTotal(item), 0) };
}

// PostgREST svarer PGRST204 for en ukendt kolonne i en insert; Postgres selv 42703.
const isMissingCreatedBy = (error: { code?: string; message: string }) =>
  (error.code === "PGRST204" || error.code === "42703") && error.message.includes("created_by");

export async function createQuote(orgId: string, input: QuoteInput): Promise<Quote> {
  if (!(await getProject(orgId, input.projectId))) throw new Error("Sagen findes ikke i organisationen.");
  const { data: latest, error: versionError } = await constructionDb()
    .from("quotes")
    .select("version")
    .eq("org_id", orgId)
    .eq("project_id", input.projectId)
    .order("version", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (versionError) throw new Error(`Kunne ikke hente tilbudsversion: ${versionError.message}`);

  const row = {
    org_id: orgId,
    project_id: input.projectId,
    version: (latest?.version ?? 0) + 1,
    total_amount: 0,
    ...(input.status ? { status: input.status } : {}),
    ...(input.notes !== undefined ? { notes: input.notes } : {}),
    ...statusTimestamps(input.status),
  };
  const insert = (values: Record<string, unknown>) => constructionDb().from("quotes").insert(values).select(COLUMNS).single();
  let { data, error } = await insert(input.createdBy ? { ...row, created_by: input.createdBy } : row);
  // Før supabase/035_quote_created_by.sql er kørt, findes kolonnen ikke: tilbuddet oprettes så uden bruger.
  if (error && input.createdBy && isMissingCreatedBy(error)) ({ data, error } = await insert(row));
  if (error) throw new Error(`Kunne ikke oprette tilbud: ${error.message}`);
  return toQuote(data);
}

// Nyeste først.
export async function getQuotes(orgId: string, filter: QuoteFilter = {}): Promise<Quote[]> {
  let query = constructionDb().from("quotes").select(COLUMNS).eq("org_id", orgId);
  if (filter.projectId) query = query.eq("project_id", filter.projectId);
  if (filter.status) query = query.eq("status", filter.status);
  const { data, error } = await query.order("created_at", { ascending: false });
  if (error) throw new Error(`Kunne ikke hente tilbud: ${error.message}`);
  return (data ?? []).map(toQuote);
}

export async function getQuote(orgId: string, quoteId: string): Promise<Quote | null> {
  const { data, error } = await constructionDb().from("quotes").select(COLUMNS).eq("org_id", orgId).eq("id", quoteId).maybeSingle();
  if (error) throw new Error(`Kunne ikke hente tilbud: ${error.message}`);
  return data ? toQuote(data) : null;
}

// null hvis tilbuddet ikke findes i organisationen.
export async function updateQuote(orgId: string, quoteId: string, update: QuoteUpdate): Promise<Quote | null> {
  const current = await getQuote(orgId, quoteId);
  if (!current) return null;
  const row: Record<string, unknown> = { ...statusTimestamps(update.status, current) };
  if (update.status !== undefined) row.status = update.status;
  if (update.notes !== undefined) row.notes = update.notes;
  if (!Object.keys(row).length) return current;
  const { data, error } = await constructionDb().from("quotes").update(row).eq("org_id", orgId).eq("id", quoteId).select(COLUMNS).maybeSingle();
  if (error) throw new Error(`Kunne ikke opdatere tilbud: ${error.message}`);
  return data ? toQuote(data) : null;
}

// Statusskift fra update_quote_status: sendt stempler sent_at, accepteret stempler accepted_at (og sent_at, hvis det mangler,
// da et accepteret tilbud også er sendt). Samme status igen ændrer intet, så tidsstemplerne ikke flytter sig.
// null hvis tilbuddet ikke findes i organisationen.
export async function updateQuoteStatus(orgId: string, quoteId: string, status: QuoteStatus): Promise<Quote | null> {
  const current = await getQuote(orgId, quoteId);
  if (!current) return null;
  if (current.status === status) return current;
  const now = new Date().toISOString();
  const row: Record<string, unknown> = { status };
  if (status === "sendt") row.sent_at = now;
  if (status === "accepteret") {
    row.accepted_at = now;
    if (!current.sentAt) row.sent_at = now;
  }
  const { data, error } = await constructionDb().from("quotes").update(row).eq("org_id", orgId).eq("id", quoteId).select(COLUMNS).maybeSingle();
  if (error) throw new Error(`Kunne ikke ændre tilbudsstatus: ${error.message}`);
  return data ? toQuote(data) : null;
}

// Tilbudsprisen: tilbuddets total_amount, som normalt er linjernes sum (quote-items.ts), men for importerede sager
// er den pris, kunden betalte, også når timeprisen ikke passer helt med den.
export const quotedPrice = (q: QuoteWithItems): number => q.quote.totalAmount ?? q.totals.estimatedTotal;

// Det tilbud, der repræsenterer sagen: det seneste accepterede, ellers den højeste version.
export function representativeQuote(quotes: QuoteWithItems[]): QuoteWithItems | undefined {
  const byVersion = [...quotes].sort((a, b) => b.quote.version - a.quote.version);
  return byVersion.find((q) => q.quote.status === "accepteret") ?? byVersion[0];
}

// Bruges til at rydde op, hvis linjerne til et nyt tilbud ikke kunne oprettes; linjerne slettes med (ON DELETE CASCADE).
export async function deleteQuote(orgId: string, quoteId: string): Promise<void> {
  const { error } = await constructionDb().from("quotes").delete().eq("org_id", orgId).eq("id", quoteId);
  if (error) throw new Error(`Kunne ikke slette tilbud: ${error.message}`);
}

export async function getQuoteWithItems(orgId: string, quoteId: string): Promise<QuoteWithItems | null> {
  const quote = await getQuote(orgId, quoteId);
  if (!quote) return null;
  const items = await getQuoteItems(orgId, quoteId);
  return { quote, items, totals: quoteTotals(items) };
}

function toQuoteWithItems(row: any): QuoteWithItems {
  const items = ((row.quote_items ?? []) as any[]).map(toQuoteItem).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return { quote: toQuote(row), items, totals: quoteTotals(items) };
}

// Tilbud med linjer for flere sager i ét opslag (til statistik pr. projekttype). withSources: også linjernes prisgrundlag
// (tilbudssiden); statistikken behøver det ikke.
export async function getQuotesWithItemsForProjects(orgId: string, projectIds: string[], { withSources = false } = {}): Promise<QuoteWithItems[]> {
  if (!projectIds.length) return [];
  const { data, error } = await withSourceFallback(() =>
    constructionDb()
      .from("quotes")
      .select(`${COLUMNS}, quote_items(${withSources ? itemColumns() : QUOTE_ITEM_COLUMNS})`)
      .eq("org_id", orgId)
      .in("project_id", projectIds),
  );
  if (error) throw new Error(`Kunne ikke hente tilbud: ${error.message}`);
  return (data ?? []).map(toQuoteWithItems);
}

const PAGE = 1000;

// Alle organisationens tilbud med linjer (til sagsoversigten), hentet i sider; uden lange id-lister i URL'en.
export async function getAllQuotesWithItems(orgId: string): Promise<QuoteWithItems[]> {
  const quotes: QuoteWithItems[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await constructionDb()
      .from("quotes")
      .select(`${COLUMNS}, quote_items(${QUOTE_ITEM_COLUMNS})`)
      .eq("org_id", orgId)
      .order("created_at", { ascending: true })
      .order("id")
      .range(from, from + PAGE - 1);
    if (error) throw new Error(`Kunne ikke hente tilbud: ${error.message}`);
    quotes.push(...(data ?? []).map(toQuoteWithItems));
    if ((data ?? []).length < PAGE) return quotes;
  }
}

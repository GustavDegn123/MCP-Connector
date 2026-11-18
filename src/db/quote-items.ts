import { toNumber } from "../lib/parse.js";
import { logWarning } from "../lib/log.js";
import { PRICE_SOURCE_COLUMNS, type PriceSource, priceSourceFromRow, priceSourceToRow } from "./price-sources.js";
import { constructionDb } from "./supabase.js";

// Linjeposter på tilbud (construction.quote_items). Tabellen har ingen org_id, så adgang tjekkes via tilbuddet:
// hvert opslag kræver, at quotes.org_id er brugerens organisation. Alle beløb i DKK, alle tidsmål i timer.
// Tilbuddets total_amount genberegnes her, når linjernes estimater ændres, så den er summen af de estimerede linjetotaler
// (importerede tilbud kan have en anden tilbudspris, der bevares, indtil estimaterne ændres).
// En linje kan også have en fast pris (fixed_price, fx en samlet pris fra et lead), der lægges til timer og materialer.
// priceSource er linjens prisgrundlag (db/price-sources.ts); kun internt, aldrig i PDF eller tilbudsmail.

export interface QuoteItem {
  id: string;
  quoteId: string;
  description: string;
  trade: string | null;
  estimatedHours: number | null;
  hourlyRate: number | null;
  estimatedMaterials: number | null;
  fixedPrice: number | null;
  actualHours: number | null;
  actualMaterials: number | null;
  createdAt: string;
  // null: intet registreret grundlag (ældre linjer, eller hentet uden kildekolonnerne, fx til statistik).
  priceSource: PriceSource | null;
}

export interface QuoteItemInput {
  description: string;
  trade?: string | null;
  estimatedHours?: number | null;
  hourlyRate?: number | null;
  estimatedMaterials?: number | null;
  fixedPrice?: number | null;
  actualHours?: number | null;
  actualMaterials?: number | null;
  // undefined: uændret; null: rydder grundlaget.
  priceSource?: PriceSource | null;
}

export type QuoteItemUpdate = Partial<QuoteItemInput>;

// Basiskolonnerne; massehentninger til statistik (db/quotes.ts) bruger kun dem.
export const QUOTE_ITEM_COLUMNS = "id, quote_id, description, trade, estimated_hours, hourly_rate, estimated_materials, fixed_price, actual_hours, actual_materials, created_at";

// Kildekolonnerne kommer med migration 033. Mangler de (migrationen er ikke kørt endnu), virker tilbud stadig: første fejl
// slår dem fra i resten af processens levetid, og linjerne gemmes og hentes uden prisgrundlag.
let sourceColumns = true;
const MISSING_COLUMN = /source_type|source_reference|reasoning|confidence/;

function isMissingSourceColumn(error: { code?: string; message?: string } | null): boolean {
  return Boolean(error && (error.code === "42703" || error.code === "PGRST204") && MISSING_COLUMN.test(error.message ?? ""));
}

export const itemColumns = () => (sourceColumns ? `${QUOTE_ITEM_COLUMNS}, ${PRICE_SOURCE_COLUMNS}` : QUOTE_ITEM_COLUMNS);

// Kører en forespørgsel med kildekolonnerne og igen uden, hvis de ikke findes i databasen. run skal bygge forespørgslen med
// itemColumns() hver gang, så andet forsøg er uden kolonnerne.
export async function withSourceFallback<T extends { error: { code?: string; message?: string } | null }>(run: () => PromiseLike<T>): Promise<T> {
  const result = await run();
  if (!sourceColumns || !isMissingSourceColumn(result.error)) return result;
  sourceColumns = false;
  logWarning("Prisgrundlag på tilbudslinjer er slået fra (kør supabase/033_quote_item_price_sources.sql)", result.error?.message);
  return run();
}


export function toQuoteItem(row: any): QuoteItem {
  return {
    id: row.id,
    quoteId: row.quote_id,
    description: row.description,
    trade: row.trade,
    estimatedHours: toNumber(row.estimated_hours),
    hourlyRate: toNumber(row.hourly_rate),
    estimatedMaterials: toNumber(row.estimated_materials),
    fixedPrice: toNumber(row.fixed_price),
    actualHours: toNumber(row.actual_hours),
    actualMaterials: toNumber(row.actual_materials),
    createdAt: row.created_at,
    priceSource: priceSourceFromRow(row),
  };
}

// Timer × timepris + materialer + fast pris; manglende felter tæller som 0.
export function estimatedLineTotal(item: Pick<QuoteItem, "estimatedHours" | "hourlyRate" | "estimatedMaterials" | "fixedPrice">): number {
  return (item.estimatedHours ?? 0) * (item.hourlyRate ?? 0) + (item.estimatedMaterials ?? 0) + (item.fixedPrice ?? 0);
}

// Samme timepris som i tilbuddet; null indtil der er registreret faktiske timer eller materialer.
export function actualLineTotal(item: QuoteItem): number | null {
  if (item.actualHours === null && item.actualMaterials === null) return null;
  return (item.actualHours ?? 0) * (item.hourlyRate ?? 0) + (item.actualMaterials ?? 0);
}

// Kun de felter, der er sat; undefined betyder "uændret".
function toRow(input: QuoteItemUpdate): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  if (input.description !== undefined) row.description = input.description;
  if (input.trade !== undefined) row.trade = input.trade;
  if (input.estimatedHours !== undefined) row.estimated_hours = input.estimatedHours;
  if (input.hourlyRate !== undefined) row.hourly_rate = input.hourlyRate;
  if (input.estimatedMaterials !== undefined) row.estimated_materials = input.estimatedMaterials;
  if (input.fixedPrice !== undefined) row.fixed_price = input.fixedPrice;
  if (input.actualHours !== undefined) row.actual_hours = input.actualHours;
  if (input.actualMaterials !== undefined) row.actual_materials = input.actualMaterials;
  if (input.priceSource !== undefined && sourceColumns) Object.assign(row, priceSourceToRow(input.priceSource));
  return row;
}

async function assertQuoteInOrg(orgId: string, quoteId: string): Promise<void> {
  const { data, error } = await constructionDb().from("quotes").select("id").eq("org_id", orgId).eq("id", quoteId).maybeSingle();
  if (error) throw new Error(`Kunne ikke hente tilbud: ${error.message}`);
  if (!data) throw new Error("Tilbuddet findes ikke i organisationen.");
}

// null hvis linjen ikke findes, eller tilbuddet ikke tilhører organisationen.
export async function getQuoteItem(orgId: string, itemId: string): Promise<QuoteItem | null> {
  const { data, error } = await withSourceFallback(() =>
    constructionDb().from("quote_items").select(`${itemColumns()}, quotes!inner(org_id)`).eq("quotes.org_id", orgId).eq("id", itemId).maybeSingle(),
  );
  if (error) throw new Error(`Kunne ikke hente linjepost: ${error.message}`);
  return data ? toQuoteItem(data) : null;
}

async function syncQuoteTotal(orgId: string, quoteId: string): Promise<void> {
  const items = await getQuoteItems(orgId, quoteId);
  const total = items.reduce((sum, item) => sum + estimatedLineTotal(item), 0);
  const { error } = await constructionDb().from("quotes").update({ total_amount: total }).eq("org_id", orgId).eq("id", quoteId);
  if (error) throw new Error(`Kunne ikke opdatere tilbuddets total: ${error.message}`);
}

// Flere linjer i ét kald. created_at sættes med 1 ms mellemrum, så linjerne bevarer rækkefølgen (der er ingen positionskolonne).
export async function createQuoteItems(orgId: string, quoteId: string, inputs: QuoteItemInput[]): Promise<QuoteItem[]> {
  if (!inputs.length) return [];
  await assertQuoteInOrg(orgId, quoteId);
  const base = Date.now();
  const rows = () => inputs.map((input, i) => ({ ...toRow(input), quote_id: quoteId, created_at: new Date(base + i).toISOString() }));
  const { data, error } = await withSourceFallback(() => constructionDb().from("quote_items").insert(rows()).select(itemColumns()));
  if (error) throw new Error(`Kunne ikke oprette linjeposter: ${error.message}`);
  await syncQuoteTotal(orgId, quoteId);
  return (data ?? []).map(toQuoteItem).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export async function createQuoteItem(orgId: string, quoteId: string, input: QuoteItemInput): Promise<QuoteItem> {
  const [item] = await createQuoteItems(orgId, quoteId, [input]);
  return item;
}

// I den rækkefølge, de blev oprettet. Tom liste, hvis tilbuddet ikke findes i organisationen.
export async function getQuoteItems(orgId: string, quoteId: string): Promise<QuoteItem[]> {
  const { data, error } = await withSourceFallback(() =>
    constructionDb()
      .from("quote_items")
      .select(`${itemColumns()}, quotes!inner(org_id)`)
      .eq("quotes.org_id", orgId)
      .eq("quote_id", quoteId)
      .order("created_at", { ascending: true }),
  );
  if (error) throw new Error(`Kunne ikke hente linjeposter: ${error.message}`);
  return (data ?? []).map(toQuoteItem);
}

// null hvis linjen ikke findes i organisationen.
export async function updateQuoteItem(orgId: string, itemId: string, update: QuoteItemUpdate): Promise<QuoteItem | null> {
  const current = await getQuoteItem(orgId, itemId);
  if (!current) return null;
  if (!Object.keys(toRow(update)).length) return current;
  // toRow pr. forsøg: uden kildekolonnerne (fallback) udelades prisgrundlaget.
  const { data, error } = await withSourceFallback(() => constructionDb().from("quote_items").update(toRow(update)).eq("id", itemId).select(itemColumns()).single());
  if (error) throw new Error(`Kunne ikke opdatere linjepost: ${error.message}`);
  // Faktiske tal påvirker ikke tilbudsprisen; kun ændrede estimater genberegner den (og overskriver fx en importeret tilbudspris).
  const estimatesChanged = (["estimatedHours", "hourlyRate", "estimatedMaterials", "fixedPrice"] as const).some((field) => update[field] !== undefined);
  if (estimatesChanged) await syncQuoteTotal(orgId, current.quoteId);
  return toQuoteItem(data);
}

// Tilbudsfelterne, som update_quote_item må rette (faktiske tal registreres med record_actuals).
export type QuoteItemFields = Pick<QuoteItemUpdate, "description" | "trade" | "estimatedHours" | "hourlyRate" | "estimatedMaterials" | "fixedPrice" | "priceSource">;

// null hvis linjen ikke findes i organisationen (tjekkes via tilbuddets org_id i updateQuoteItem).
// Tilbudsprisen genberegnes, når timer, timepris, materialer eller fast pris ændres; en ren tekstrettelse bevarer fx en importeret pris.
export function updateQuoteItemFields(orgId: string, itemId: string, fields: QuoteItemFields): Promise<QuoteItem | null> {
  const { description, trade, estimatedHours, hourlyRate, estimatedMaterials, fixedPrice, priceSource } = fields;
  return updateQuoteItem(orgId, itemId, { description, trade, estimatedHours, hourlyRate, estimatedMaterials, fixedPrice, priceSource });
}

export const LAST_QUOTE_ITEM_ERROR = "Linjeposten er tilbuddets sidste, og et tilbud skal have mindst én linjepost. Ret linjeposten i stedet, eller opret et nyt tilbud.";

// false hvis linjen ikke findes i organisationen. Tilbuddets sidste linjepost kan ikke slettes.
export async function deleteQuoteItem(orgId: string, itemId: string): Promise<boolean> {
  const current = await getQuoteItem(orgId, itemId);
  if (!current) return false;
  if ((await getQuoteItems(orgId, current.quoteId)).length <= 1) throw new Error(LAST_QUOTE_ITEM_ERROR);
  const { error } = await constructionDb().from("quote_items").delete().eq("id", itemId);
  if (error) throw new Error(`Kunne ikke slette linjepost: ${error.message}`);
  await syncQuoteTotal(orgId, current.quoteId);
  return true;
}

import { constructionDb } from "./supabase.js";

// Intelligens (construction.intelligence_items, supabase/026_intelligence_items.sql): virksomhedens vidensbase med skabeloner,
// erfaringstal, regler og standarder. Serveren bruger service-nøglen, så alle opslag og ændringer filtrerer på org_id.

export const INTELLIGENCE_CATEGORIES = ["skabelon", "erfaringstal", "regel", "standard"] as const;
export type IntelligenceCategory = (typeof INTELLIGENCE_CATEGORIES)[number];

// Områderne pr. kategori (fanernes filtre og dialogens valg).
export const INTELLIGENCE_AREAS = {
  skabelon: ["tilbud", "mail", "projekt", "fakturering"],
  erfaringstal: ["timer", "materialer", "priser", "underentreprenoerer", "daekningsbidrag"],
  regel: ["tilbud", "fakturering", "mail", "projekt"],
  standard: ["jura", "byggeteknik"],
} as const satisfies Record<IntelligenceCategory, readonly string[]>;

export interface IntelligenceItem {
  id: string;
  orgId: string;
  category: IntelligenceCategory;
  name: string;
  description: string | null;
  area: string | null;
  content: string | null;
  ownerName: string | null;
  usageCount: number;
  // Andre poster, denne bygger på eller bruges i (regel → erfaringstal).
  links: string[];
  // En vedhæftet fil (construction.documents).
  documentId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface IntelligenceInput {
  category: IntelligenceCategory;
  name: string;
  description?: string | null;
  area?: string | null;
  content?: string | null;
  links?: string[];
  documentId?: string | null;
}

const COLUMNS = "id, org_id, category, name, description, area, content, owner_name, usage_count, metadata, created_at, updated_at";

function toItem(row: any): IntelligenceItem {
  const metadata = row.metadata && typeof row.metadata === "object" ? row.metadata : {};
  return {
    id: row.id,
    orgId: row.org_id,
    category: row.category,
    name: row.name,
    description: row.description ?? null,
    area: row.area ?? null,
    content: row.content ?? null,
    ownerName: row.owner_name ?? null,
    usageCount: typeof row.usage_count === "number" ? row.usage_count : 0,
    links: Array.isArray(metadata.links) ? metadata.links.filter((id: unknown): id is string => typeof id === "string") : [],
    documentId: typeof metadata.document_id === "string" ? metadata.document_id : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at ?? row.created_at,
  };
}

function metadataOf(input: Pick<IntelligenceInput, "links" | "documentId">, current: Record<string, unknown> = {}): Record<string, unknown> {
  const metadata = { ...current };
  if (input.links !== undefined) metadata.links = input.links;
  if (input.documentId !== undefined) metadata.document_id = input.documentId;
  return metadata;
}

// Nyeste først.
export async function listIntelligenceItems(orgId: string, filter: { category?: IntelligenceCategory; area?: string } = {}): Promise<IntelligenceItem[]> {
  let query = constructionDb().from("intelligence_items").select(COLUMNS).eq("org_id", orgId);
  if (filter.category) query = query.eq("category", filter.category);
  if (filter.area) query = query.eq("area", filter.area);
  const { data, error } = await query.order("created_at", { ascending: false });
  if (error) throw new Error(`Kunne ikke hente Intelligens: ${error.message}`);
  return (data ?? []).map(toItem);
}

export async function getIntelligenceItem(orgId: string, id: string): Promise<IntelligenceItem | null> {
  const { data, error } = await constructionDb().from("intelligence_items").select(COLUMNS).eq("org_id", orgId).eq("id", id).maybeSingle();
  if (error) throw new Error(`Kunne ikke hente posten: ${error.message}`);
  return data ? toItem(data) : null;
}

export async function createIntelligenceItem(orgId: string, input: IntelligenceInput, ownerName: string): Promise<IntelligenceItem> {
  const { data, error } = await constructionDb()
    .from("intelligence_items")
    .insert({
      org_id: orgId,
      category: input.category,
      name: input.name,
      description: input.description ?? null,
      area: input.area ?? null,
      content: input.content ?? null,
      owner_name: ownerName,
      usage_count: 0,
      metadata: metadataOf(input),
    })
    .select(COLUMNS)
    .single();
  if (error) throw new Error(`Kunne ikke gemme posten: ${error.message}`);
  return toItem(data);
}

// Kun de felter, der er sat; undefined betyder "uændret".
export async function updateIntelligenceItem(orgId: string, id: string, patch: Partial<IntelligenceInput>): Promise<IntelligenceItem | null> {
  const current = await getIntelligenceItem(orgId, id);
  if (!current) return null;
  const row: Record<string, unknown> = { updated_at: new Date().toISOString() };
  for (const [key, column] of [["category", "category"], ["name", "name"], ["description", "description"], ["area", "area"], ["content", "content"]] as const) {
    if (patch[key] !== undefined) row[column] = patch[key];
  }
  if (patch.links !== undefined || patch.documentId !== undefined) {
    row.metadata = metadataOf(patch, { links: current.links, ...(current.documentId ? { document_id: current.documentId } : {}) });
  }
  const { data, error } = await constructionDb().from("intelligence_items").update(row).eq("org_id", orgId).eq("id", id).select(COLUMNS);
  if (error) throw new Error(`Kunne ikke opdatere posten: ${error.message}`);
  return data?.[0] ? toItem(data[0]) : null;
}

export async function deleteIntelligenceItem(orgId: string, id: string): Promise<boolean> {
  const { data, error } = await constructionDb().from("intelligence_items").delete().eq("org_id", orgId).eq("id", id).select("id");
  if (error) throw new Error(`Kunne ikke slette posten: ${error.message}`);
  return Boolean(data?.length);
}

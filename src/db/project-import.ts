import { randomUUID } from "node:crypto";
import { normalizeCustomerName } from "../lib/parse.js";
import { constructionDb } from "./supabase.js";
import { COMPLETED_STATUS } from "./projects.js";

// Import af historiske sager (fra connectors/construction/import.ts) i construction-schemaet: kunder, sager,
// ét accepteret tilbud pr. sag og linjeposter, hvor faktiske tal er lig de estimerede (for afsluttede sager er tilbud = virkelighed).
// Alt får organisationens org_id. Rækkerne indsættes i batches med id'er sat her, så intet afhænger af rækkefølgen i svaret;
// fejler et trin, slettes det, der allerede er oprettet i denne import, igen.

// Noten på importerede tilbud. Den markerer også sagen som historisk, så den ikke regnes som ufaktureret (project-invoices.ts).
export const IMPORTED_QUOTE_NOTE = "Importeret fra Excel";

export interface ImportItemInput {
  description: string;
  trade: string | null;
  hours: number | null;
  materials: number | null;
  hourlyRate: number | null;
}

export interface ImportProjectInput {
  title: string;
  address: string;
  type: string | null;
  squareMeters: number | null;
  customerName: string | null;
  // YYYY-MM-DD
  startDate: string | null;
  completedDate: string | null;
  total: number | null;
  items: ImportItemInput[];
}

export interface ImportResult {
  projects: number;
  customersCreated: number;
  customersReused: number;
  lineItems: number;
}

export interface ImportContext {
  newCustomers: number;
  existingCustomers: number;
  // Sager i filen, hvis adresse allerede findes på en sag i organisationen (mulig dobbeltimport).
  existingAddresses: number;
}

const BATCH = 500;
const DELETE_BATCH = 200;
const PAGE = 1000;

// Kunder dedupliceres på navn som ved auto-kobling af fakturaer: uden selskabsform, tegnsætning og forskel på store og små bogstaver.
export const customerKey = (name: string) => normalizeCustomerName(name);
const addressKey = (address: string) => address.trim().replace(/\s+/g, " ").toLowerCase();

async function allRows(table: "customers" | "projects", columns: string, orgId: string): Promise<any[]> {
  const rows: any[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await constructionDb().from(table).select(columns).eq("org_id", orgId).order("id").range(from, from + PAGE - 1);
    if (error) throw new Error(`Kunne ikke hente ${table}: ${error.message}`);
    rows.push(...(data ?? []));
    if ((data ?? []).length < PAGE) return rows;
  }
}

async function existingCustomerIds(orgId: string): Promise<Map<string, string>> {
  const rows = await allRows("customers", "id, name", orgId);
  const map = new Map<string, string>();
  // Ved eksisterende dubletter genbruges den først fundne.
  for (const row of rows) if (!map.has(customerKey(row.name))) map.set(customerKey(row.name), row.id);
  return map;
}

// Til preview: hvor mange kunder oprettes, og om sagerne ser ud til at være importeret før.
export async function importContext(orgId: string, projects: Pick<ImportProjectInput, "customerName" | "address">[]): Promise<ImportContext> {
  const [customers, existingProjects] = await Promise.all([existingCustomerIds(orgId), allRows("projects", "id, address", orgId)]);
  const names = new Set(projects.flatMap((p) => (p.customerName ? [customerKey(p.customerName)] : [])));
  const addresses = new Set(existingProjects.flatMap((p) => (p.address ? [addressKey(p.address)] : [])));
  const known = [...names].filter((n) => customers.has(n)).length;
  return {
    newCustomers: names.size - known,
    existingCustomers: known,
    existingAddresses: projects.filter((p) => addresses.has(addressKey(p.address))).length,
  };
}

async function insertBatches(table: "customers" | "projects" | "quotes" | "quote_items", rows: Record<string, unknown>[]): Promise<void> {
  for (let i = 0; i < rows.length; i += BATCH) {
    const { error } = await constructionDb().from(table).insert(rows.slice(i, i + BATCH));
    if (error) throw new Error(`Kunne ikke gemme ${table}: ${error.message}`);
  }
}

async function deleteIds(orgId: string, table: "customers" | "projects", ids: string[]): Promise<void> {
  for (let i = 0; i < ids.length; i += DELETE_BATCH) {
    const { error } = await constructionDb().from(table).delete().eq("org_id", orgId).in("id", ids.slice(i, i + DELETE_BATCH));
    if (error) throw new Error(`Kunne ikke rydde op i ${table}: ${error.message}`);
  }
}

// Middag UTC, så datoen er den samme kalenderdag i dansk tid.
const timestamp = (date: string | null) => (date ? `${date}T12:00:00Z` : new Date().toISOString());

export async function importProjects(orgId: string, projects: ImportProjectInput[]): Promise<ImportResult> {
  const customerIds = await existingCustomerIds(orgId);
  const existingKeys = new Set(customerIds.keys());
  const reusedKeys = new Set<string>();
  const newCustomers: Record<string, unknown>[] = [];
  const customerIdFor = (name: string | null): string | null => {
    if (!name?.trim()) return null;
    const key = customerKey(name);
    if (existingKeys.has(key)) reusedKeys.add(key);
    const existing = customerIds.get(key);
    if (existing) return existing;
    const id = randomUUID();
    customerIds.set(key, id);
    newCustomers.push({ id, org_id: orgId, name: name.trim().replace(/\s+/g, " ") });
    return id;
  };

  const projectRows: Record<string, unknown>[] = [];
  const quoteRows: Record<string, unknown>[] = [];
  const itemRows: Record<string, unknown>[] = [];
  const base = Date.now();
  for (const project of projects) {
    const projectId = randomUUID();
    const quoteId = randomUUID();
    const completedAt = timestamp(project.completedDate ?? project.startDate);
    const createdAt = project.startDate ? timestamp(project.startDate) : completedAt;
    projectRows.push({
      id: projectId,
      org_id: orgId,
      customer_id: customerIdFor(project.customerName),
      title: project.title,
      address: project.address,
      type: project.type,
      square_meters: project.squareMeters,
      status: COMPLETED_STATUS,
      created_at: createdAt,
      completed_at: completedAt,
    });
    const estimated = project.items.reduce((sum, i) => sum + (i.hours ?? 0) * (i.hourlyRate ?? 0) + (i.materials ?? 0), 0);
    quoteRows.push({
      id: quoteId,
      org_id: orgId,
      project_id: projectId,
      version: 1,
      total_amount: project.total ?? Math.round(estimated * 100) / 100,
      status: "accepteret",
      sent_at: createdAt,
      accepted_at: createdAt,
      notes: IMPORTED_QUOTE_NOTE,
    });
    for (const item of project.items) {
      itemRows.push({
        quote_id: quoteId,
        description: item.description,
        trade: item.trade,
        estimated_hours: item.hours,
        hourly_rate: item.hourlyRate,
        estimated_materials: item.materials,
        actual_hours: item.hours,
        actual_materials: item.materials,
        // Linjerne bevarer rækkefølgen (der er ingen positionskolonne; se quote-items.ts).
        created_at: new Date(base + itemRows.length).toISOString(),
      });
    }
  }

  const createdCustomers = newCustomers.map((c) => c.id as string);
  const createdProjects = projectRows.map((p) => p.id as string);
  try {
    await insertBatches("customers", newCustomers);
    await insertBatches("projects", projectRows);
    await insertBatches("quotes", quoteRows);
    await insertBatches("quote_items", itemRows);
  } catch (err) {
    // Sager slettes først (tilbud og linjer følger med via ON DELETE CASCADE), derefter de nye kunder.
    try {
      await deleteIds(orgId, "projects", createdProjects);
      await deleteIds(orgId, "customers", createdCustomers);
    } catch (cleanupErr) {
      console.error("Import: kunne ikke rydde op efter fejl:", cleanupErr);
    }
    throw err;
  }
  return { projects: projectRows.length, customersCreated: newCustomers.length, customersReused: reusedKeys.size, lineItems: itemRows.length };
}

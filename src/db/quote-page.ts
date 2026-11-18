import * as z from "zod/v4";
import { CONFIDENCE_LEVELS, PRICE_SOURCE_TYPES, REASONING_MAX, SOURCE_REFERENCE_KINDS } from "./price-sources.js";
import { supabase } from "./supabase.js";

// Tilbudssidens egne data (supabase/025_quote_page.sql): brugerens rettelser (public.quote_workspaces) og kommentarer
// (public.quote_comments), begge pr. quote_key (henvendelsens id, ellers tilbuddets id). Serveren bruger service-nøglen, så alle
// opslag filtrerer på org_id. Uden migration 025 virker siden stadig: arbejdsdata er tomme, og kommentarer kan ikke gemmes.

export const QUOTE_TYPES = ["simple", "standard", "enterprise"] as const;
export type QuoteType = (typeof QUOTE_TYPES)[number];
export const CONTRACT_FORMS = ["fixed", "time_material", "mixed"] as const;

const MONEY = 1_000_000_000;
const text = (max: number) => z.string().trim().max(max);
const id = z.string().trim().min(1).max(100);

// Postens prisgrundlag (db/price-sources.ts): fra tilbudslinjen, eller "manual" når brugeren har rettet prisen på siden.
export const lineSourceSchema = z.object({
  type: z.enum(PRICE_SOURCE_TYPES),
  reference: z.object({ kind: z.enum(SOURCE_REFERENCE_KINDS), id: text(100).min(1), label: text(200).min(1) }).nullable(),
  reasoning: text(REASONING_MAX).nullable(),
  confidence: z.enum(CONFIDENCE_LEVELS).nullable(),
});

export const quoteLineSchema = z.object({
  id,
  category: text(100).min(1),
  description: text(500).min(1),
  quantity: z.number().min(0).max(MONEY),
  unit: text(30),
  unitPrice: z.number().min(0).max(MONEY),
  basis: text(200).nullable(),
  // Valgfri: poster gemt før prisgrundlaget fandtes har det ikke.
  source: lineSourceSchema.nullable().optional(),
});
export type QuoteLine = z.output<typeof quoteLineSchema>;

export const milestoneSchema = z.object({ id, phase: text(200).min(1), percent: z.number().min(0).max(100) });

export const reservationSchema = z.object({
  id,
  title: text(200).min(1),
  description: text(2000),
  suggested: z.boolean(),
  selected: z.boolean(),
});

export const subcontractorSchema = z.object({
  id,
  trade: text(100).min(1),
  company: text(200).min(1),
  price: z.number().min(0).max(MONEY).nullable(),
  leadTime: text(100).nullable(),
  included: text(1000).nullable(),
  excluded: text(1000).nullable(),
  recommended: z.boolean(),
});

// Det, brugeren kan rette på siden (PUT /api/quotes/:id/workspace). Alt er valgfrit; kun sendte felter ændres.
export const workspacePatchSchema = z.object({
  quoteType: z.enum(QUOTE_TYPES),
  contract: text(100).nullable(),
  contractForm: z.enum(CONTRACT_FORMS).nullable(),
  milestones: z.array(milestoneSchema).max(30),
  lines: z.array(quoteLineSchema).max(300),
  riskPercent: z.number().min(0).max(100),
  marginPercent: z.number().min(0).max(100),
  quantitiesConfirmed: z.boolean(),
  selectedQuestions: z.array(id).max(100),
  reservations: z.array(reservationSchema).max(50),
  subcontractors: z.array(subcontractorSchema).max(100),
  letter: text(20_000).nullable(),
}).partial();
export type WorkspacePatch = z.output<typeof workspacePatchSchema>;

// AI'ens analyse af udbudsmaterialet; skrives kun af agenten, aldrig af PUT'en.
const findingSchema = z.object({
  id,
  title: z.string(),
  priority: z.enum(["high", "medium", "low"]),
  description: z.string(),
  source: z.object({ document: z.string(), section: z.string().nullable().catch(null), page: z.number().nullable().catch(null) }).nullable().catch(null),
});
const questionSchema = z.object({ id, text: z.string(), findingId: z.string().nullable().catch(null) });
const analysisSchema = z.object({ findings: z.array(findingSchema).catch([]), questions: z.array(questionSchema).catch([]) });

export type Finding = z.output<typeof findingSchema>;
export type CustomerQuestion = z.output<typeof questionSchema>;

// Gemte data læses felt for felt: et ugyldigt felt (fx fra en ældre version) bliver undefined i stedet for at kassere resten.
const storedSchema = z.object({
  ...Object.fromEntries(Object.entries(workspacePatchSchema.shape).map(([key, schema]) => [key, (schema as z.ZodType).catch(undefined)])),
  quantitiesConfirmedAt: z.string().nullable().optional().catch(null),
  quantitiesConfirmedBy: z.string().nullable().optional().catch(null),
  analysis: analysisSchema.nullable().optional().catch(null),
}) as unknown as z.ZodType<WorkspacePatch & { quantitiesConfirmedAt?: string | null; quantitiesConfirmedBy?: string | null; analysis?: z.output<typeof analysisSchema> | null }>;

export type WorkspaceData = z.output<typeof storedSchema>;

export interface Workspace {
  data: WorkspaceData;
  updatedAt: string | null;
  updatedBy: string | null;
}

// Tabellen findes ikke (migration 025 er ikke kørt): Postgres' 42P01 eller PostgRESTs skema-cache.
const MISSING_TABLE = new Set(["42P01", "PGRST205"]);
const missingTable = (error: { code?: string } | null) => Boolean(error?.code && MISSING_TABLE.has(error.code));

export class QuotePageStorageError extends Error {
  constructor() {
    super("Tilbudssidens tabeller mangler. Kør supabase/025_quote_page.sql.");
    this.name = "QuotePageStorageError";
  }
}

export function parseWorkspace(raw: unknown): WorkspaceData {
  const parsed = storedSchema.safeParse(raw && typeof raw === "object" ? raw : {});
  if (!parsed.success) return {};
  return Object.fromEntries(Object.entries(parsed.data).filter(([, v]) => v !== undefined)) as WorkspaceData;
}

export async function getWorkspace(orgId: string, quoteKey: string): Promise<Workspace> {
  const { data, error } = await supabase().from("quote_workspaces").select("data, updated_at, updated_by").eq("org_id", orgId).eq("quote_key", quoteKey).maybeSingle();
  if (missingTable(error)) return { data: {}, updatedAt: null, updatedBy: null };
  if (error) throw new Error(`Kunne ikke hente tilbuddets arbejdsdata: ${error.message}`);
  return { data: parseWorkspace(data?.data), updatedAt: data?.updated_at ?? null, updatedBy: data?.updated_by ?? null };
}

// Fletter ændringen ind i de gemte data. quantitiesConfirmed stempler hvem og hvornår; rettes posterne bagefter, skal
// mængderne bekræftes igen.
export async function saveWorkspace(orgId: string, quoteKey: string, patch: WorkspacePatch, by: string, extra: Partial<WorkspaceData> = {}): Promise<Workspace> {
  const current = await getWorkspace(orgId, quoteKey);
  const next: WorkspaceData = { ...current.data, ...patch, ...extra };
  if (patch.quantitiesConfirmed === true && !current.data.quantitiesConfirmed) {
    next.quantitiesConfirmedAt = new Date().toISOString();
    next.quantitiesConfirmedBy = by;
  }
  const linesChanged = patch.lines !== undefined && JSON.stringify(patch.lines) !== JSON.stringify(current.data.lines);
  if (patch.quantitiesConfirmed === false || (linesChanged && patch.quantitiesConfirmed === undefined)) {
    next.quantitiesConfirmed = false;
    next.quantitiesConfirmedAt = null;
    next.quantitiesConfirmedBy = null;
  }
  const updatedAt = new Date().toISOString();
  const { error } = await supabase()
    .from("quote_workspaces")
    .upsert({ org_id: orgId, quote_key: quoteKey, data: next, updated_at: updatedAt, updated_by: by }, { onConflict: "org_id,quote_key" });
  if (missingTable(error)) throw new QuotePageStorageError();
  if (error) throw new Error(`Kunne ikke gemme tilbuddet: ${error.message}`);
  return { data: next, updatedAt, updatedBy: by };
}

export interface QuoteComment {
  id: string;
  userName: string;
  contextLabel: string | null;
  text: string;
  createdAt: string;
}

const toComment = (row: any): QuoteComment => ({ id: row.id, userName: row.user_name, contextLabel: row.context_label ?? null, text: row.text, createdAt: row.created_at });
const COMMENT_COLUMNS = "id, user_name, context_label, text, created_at";

// Ældste først. available er false uden migration 025.
export async function listQuoteComments(orgId: string, quoteKey: string): Promise<{ available: boolean; comments: QuoteComment[] }> {
  const { data, error } = await supabase().from("quote_comments").select(COMMENT_COLUMNS).eq("org_id", orgId).eq("quote_id", quoteKey).order("created_at", { ascending: true }).limit(500);
  if (missingTable(error)) return { available: false, comments: [] };
  if (error) throw new Error(`Kunne ikke hente kommentarer: ${error.message}`);
  return { available: true, comments: (data ?? []).map(toComment) };
}

export async function addQuoteComment(orgId: string, quoteKey: string, input: { userName: string; contextLabel: string | null; text: string }): Promise<QuoteComment> {
  const { data, error } = await supabase()
    .from("quote_comments")
    .insert({ org_id: orgId, quote_id: quoteKey, user_name: input.userName, context_label: input.contextLabel, text: input.text, created_at: new Date().toISOString() })
    .select(COMMENT_COLUMNS)
    .single();
  if (missingTable(error)) throw new QuotePageStorageError();
  if (error) throw new Error(`Kunne ikke gemme kommentaren: ${error.message}`);
  return toComment(data);
}

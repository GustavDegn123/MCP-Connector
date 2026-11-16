import { getCustomer } from "./customers.js";
import { logWarning } from "../lib/log.js";
import { toNumber } from "../lib/parse.js";
import { constructionDb } from "./supabase.js";

// Sager (construction.projects): organisationens byggesager. Serveren bruger service-nøglen, så adgang tjekkes her:
// alle opslag filtrerer på org_id, og en kunde knyttet til sagen skal tilhøre samme organisation.

// Tabellen har ingen check-constraint; platformen bruger disse værdier ("ny" er tabellens default).
export const PROJECT_STATUSES = ["ny", "tilbud_sendt", "accepteret", "i_gang", "afsluttet", "annulleret"] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];
// Afsluttede sager er grundlaget for statistik pr. projekttype.
export const COMPLETED_STATUS: ProjectStatus = "afsluttet";
// Hvor sagen kom fra: oprettet manuelt, fra en kundehenvendelse i indbakken eller importeret (tabellens default er manual).
export type ProjectSource = "manual" | "inbox" | "import";

export interface Project {
  id: string;
  orgId: string;
  customerId: string | null;
  title: string;
  address: string | null;
  type: string | null;
  squareMeters: number | null;
  status: string;
  // YYYY-MM-DD
  deadline: string | null;
  notes: string | null;
  source: ProjectSource;
  createdAt: string;
  completedAt: string | null;
}

export interface ProjectInput {
  title: string;
  customerId?: string | null;
  address?: string | null;
  type?: string | null;
  squareMeters?: number | null;
  status?: ProjectStatus;
  deadline?: string | null;
  notes?: string | null;
}

export type ProjectUpdate = Partial<ProjectInput>;

export interface ProjectFilter {
  status?: ProjectStatus;
  customerId?: string;
  type?: string;
}

const COLUMNS = "id, org_id, customer_id, title, address, type, square_meters, status, deadline, notes, source, created_at, completed_at";


function toProject(row: any): Project {
  return {
    id: row.id,
    orgId: row.org_id,
    customerId: row.customer_id,
    title: row.title,
    address: row.address,
    type: row.type,
    squareMeters: toNumber(row.square_meters),
    status: row.status ?? "ny",
    deadline: row.deadline,
    notes: row.notes,
    source: row.source ?? "manual",
    createdAt: row.created_at,
    completedAt: row.completed_at,
  };
}

// Kun de felter, der er sat; undefined betyder "uændret". Projekttypen gemmes med små bogstaver, så statistikken kan gruppere.
function toRow(input: ProjectUpdate): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  if (input.title !== undefined) row.title = input.title;
  if (input.customerId !== undefined) row.customer_id = input.customerId;
  if (input.address !== undefined) row.address = input.address;
  if (input.type !== undefined) row.type = input.type === null ? null : normalizeProjectType(input.type);
  if (input.squareMeters !== undefined) row.square_meters = input.squareMeters;
  if (input.status !== undefined) row.status = input.status;
  if (input.deadline !== undefined) row.deadline = input.deadline;
  if (input.notes !== undefined) row.notes = input.notes;
  return row;
}

export function normalizeProjectType(type: string): string {
  return type.trim().toLowerCase();
}

async function assertCustomerInOrg(orgId: string, customerId: string | null | undefined): Promise<void> {
  if (!customerId) return;
  if (!(await getCustomer(orgId, customerId))) throw new Error("Kunden findes ikke i organisationen.");
}

export async function createProject(orgId: string, input: ProjectInput, source?: ProjectSource): Promise<Project> {
  await assertCustomerInOrg(orgId, input.customerId);
  const row = toRow(input);
  if (source) row.source = source;
  if (input.status === COMPLETED_STATUS) row.completed_at = new Date().toISOString();
  const { data, error } = await constructionDb()
    .from("projects")
    .insert({ ...row, org_id: orgId })
    .select(COLUMNS)
    .single();
  if (error) throw new Error(`Kunne ikke oprette sag: ${error.message}`);
  return toProject(data);
}

// PostgREST returnerer højst 1000 rækker pr. kald, så der hentes i sider.
const PAGE = 1000;

// Nyeste først.
export async function getProjects(orgId: string, filter: ProjectFilter = {}): Promise<Project[]> {
  const projects: Project[] = [];
  for (let from = 0; ; from += PAGE) {
    let query = constructionDb().from("projects").select(COLUMNS).eq("org_id", orgId);
    if (filter.status) query = query.eq("status", filter.status);
    if (filter.customerId) query = query.eq("customer_id", filter.customerId);
    if (filter.type) query = query.eq("type", normalizeProjectType(filter.type));
    const { data, error } = await query.order("created_at", { ascending: false }).order("id").range(from, from + PAGE - 1);
    if (error) throw new Error(`Kunne ikke hente sager: ${error.message}`);
    projects.push(...(data ?? []).map(toProject));
    if ((data ?? []).length < PAGE) return projects;
  }
}

export async function getProject(orgId: string, projectId: string): Promise<Project | null> {
  const { data, error } = await constructionDb().from("projects").select(COLUMNS).eq("org_id", orgId).eq("id", projectId).maybeSingle();
  if (error) throw new Error(`Kunne ikke hente sag: ${error.message}`);
  return data ? toProject(data) : null;
}

// BBR-data for sagens adresse (fra lookup_bbr), gemt som jsonb i bbr_data.
export async function setProjectBbrData(orgId: string, projectId: string, bbrData: unknown): Promise<void> {
  const { error } = await constructionDb().from("projects").update({ bbr_data: bbrData }).eq("org_id", orgId).eq("id", projectId);
  if (error) throw new Error(`Kunne ikke gemme BBR-data på sagen: ${error.message}`);
}

// null hvis sagen ikke findes i organisationen. Skifter status til afsluttet, sættes completed_at; skifter den væk, nulstilles den.
export async function updateProject(orgId: string, projectId: string, update: ProjectUpdate): Promise<Project | null> {
  const current = await getProject(orgId, projectId);
  if (!current) return null;
  await assertCustomerInOrg(orgId, update.customerId);
  const row = toRow(update);
  if (update.status !== undefined && update.status !== current.status) {
    row.completed_at = update.status === COMPLETED_STATUS ? new Date().toISOString() : null;
  }
  if (!Object.keys(row).length) return current;
  const { data, error } = await constructionDb()
    .from("projects")
    .update(row)
    .eq("org_id", orgId)
    .eq("id", projectId)
    .select(COLUMNS)
    .maybeSingle();
  if (error) throw new Error(`Kunne ikke opdatere sag: ${error.message}`);
  return data ? toProject(data) : null;
}

// Kun til oprydning efter en fejlet oprettelse (connectors/quotes/create-deal.ts): sagens tilbud og linjer slettes med (cascade).
export async function deleteProject(orgId: string, projectId: string): Promise<void> {
  const { error } = await constructionDb().from("projects").delete().eq("org_id", orgId).eq("id", projectId);
  if (error) throw new Error(`Kunne ikke slette sag: ${error.message}`);
}

// --- Kobling til et eksternt sagssystem (projects.external_ref, jsonb, migration 024) ---

// Sagen i Ordrestyring eller Minuba, som sagen er oprettet i (jobs/sync-external.ts). Kolonnen læses og skrives for sig, så en
// database uden migrationen aldrig vælter sagerne: opslag giver ingen koblinger, og gem returnerer false.
export type ExternalSystem = "ordrestyring" | "minuba";

export interface ExternalRef {
  system: ExternalSystem;
  caseId: string;
  caseNumber: string | null;
  debtorId: string | null;
  syncedAt: string;
}

const UNDEFINED_COLUMN = "42703";

function toExternalRef(value: unknown): ExternalRef | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if ((v.system !== "ordrestyring" && v.system !== "minuba") || v.case_id === undefined || v.case_id === null) return null;
  return {
    system: v.system,
    caseId: String(v.case_id),
    caseNumber: v.case_number === undefined || v.case_number === null ? null : String(v.case_number),
    debtorId: v.debtor_id === undefined || v.debtor_id === null ? null : String(v.debtor_id),
    syncedAt: typeof v.synced_at === "string" ? v.synced_at : "",
  };
}

// Sagernes koblinger pr. sags-id; tom, hvis kolonnen ikke findes endnu.
export async function getProjectExternalRefs(orgId: string, projectIds?: string[]): Promise<Map<string, ExternalRef>> {
  const refs = new Map<string, ExternalRef>();
  for (let from = 0; ; from += PAGE) {
    let query = constructionDb().from("projects").select("id, external_ref").eq("org_id", orgId);
    if (projectIds) query = query.in("id", projectIds);
    const { data, error } = await query.order("id").range(from, from + PAGE - 1);
    if (error?.code === UNDEFINED_COLUMN) return refs;
    if (error) throw new Error(`Kunne ikke hente sagernes eksterne koblinger: ${error.message}`);
    for (const row of data ?? []) {
      const ref = toExternalRef(row.external_ref);
      if (ref) refs.set(row.id, ref);
    }
    if ((data ?? []).length < PAGE) return refs;
  }
}

// false, hvis databasen mangler kolonnen (migration 024 er ikke kørt).
export async function setProjectExternalRef(orgId: string, projectId: string, ref: ExternalRef): Promise<boolean> {
  const { error } = await constructionDb()
    .from("projects")
    .update({ external_ref: { system: ref.system, case_id: ref.caseId, case_number: ref.caseNumber, debtor_id: ref.debtorId, synced_at: ref.syncedAt } })
    .eq("org_id", orgId)
    .eq("id", projectId);
  if (error?.code === UNDEFINED_COLUMN) {
    logWarning("construction.projects.external_ref findes ikke endnu (migration 024); koblingen gemmes kun i sagens noter", error.message);
    return false;
  }
  if (error) throw new Error(`Kunne ikke gemme sagens eksterne kobling: ${error.message}`);
  return true;
}

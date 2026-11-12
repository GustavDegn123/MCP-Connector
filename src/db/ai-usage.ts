import { supabase } from "./supabase.js";

// Læsning af ai_usage_logs (supabase/029_ai_usage_logs.sql) til platform admins AI Usage-side (GET /api/admin/ai-usage).
// Rækkerne skrives af services/usage-tracking.ts. Måneder og dage er i UTC, som den øvrige forbrugsstatistik (db/usage.ts).

interface AiUsageRow {
  org_id: string;
  user_id: string | null;
  task_type: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number | null;
  cache_creation_tokens: number | null;
  cost_usd: number | string | null;
  key_source: "platform" | "org";
  created_at: string;
}

export interface AiUsageTotals {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  // Alle fire tokentyper.
  totalTokens: number;
  costUsd: number;
  // Den del af costUsd, der er kørt på platformens nøgle (vi betaler); resten betaler organisationen selv.
  platformKeyCostUsd: number;
}

export interface AiUsageFilters {
  // Periode [start, end). Uden start/end: de seneste `months` kalendermåneder til og med nu.
  start?: Date;
  end?: Date;
  months?: number;
  model?: string;
  orgId?: string;
  userId?: string;
}

export interface AiUsageReport {
  start: string;
  end: string;
  // Måneder (YYYY-MM), som perioden dækker, ældste først.
  months: string[];
  // Perioden lige før, til sammenligning: de tilsvarende hele kalendermåneder, hvis perioden starter den 1., ellers en lige så
  // lang periode umiddelbart før.
  previous: { start: string; end: string; byOrg: (AiUsageTotals & { orgId: string })[] };
  monthly: (AiUsageTotals & { orgId: string; month: string })[];
  byTask: (AiUsageTotals & { orgId: string; month: string; taskType: string })[];
  // Kun dage med forbrug.
  daily: (AiUsageTotals & { orgId: string; date: string })[];
  byModel: (AiUsageTotals & { model: string })[];
  // Pr. bruger og organisation; userId/email null er baggrundsjobs (salgsagenten). Dyreste først.
  byUser: (AiUsageTotals & { orgId: string; userId: string | null; email: string | null; lastActiveAt: string })[];
  // Til filtrene: modeller brugt i perioden (uanset model-filteret) og alle måneder med data.
  availableModels: string[];
  availableMonths: string[];
  filters: { model: string | null; orgId: string | null; userId: string | null };
}

const PAGE_SIZE = 1000;
const COLUMNS = "org_id, user_id, task_type, model, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, cost_usd, key_source, created_at";

// Supabase returnerer højst 1000 rækker ad gangen, så perioden hentes side for side.
// Org og bruger filtreres i databasen; modellen i getAiUsageReport, så filter-dropdownen kan vise alle brugte modeller.
async function fetchRows(start: Date, end: Date, { orgId, userId }: Pick<AiUsageFilters, "orgId" | "userId"> = {}): Promise<AiUsageRow[]> {
  const rows: AiUsageRow[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    let query = supabase().from("ai_usage_logs").select(COLUMNS).gte("created_at", start.toISOString()).lt("created_at", end.toISOString());
    if (orgId) query = query.eq("org_id", orgId);
    if (userId) query = query.eq("user_id", userId);
    const { data, error } = await query
      .order("created_at")
      .order("id")
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(`Kunne ikke hente AI-forbrug: ${error.message}`);
    rows.push(...((data ?? []) as AiUsageRow[]));
    if ((data ?? []).length < PAGE_SIZE) return rows;
  }
}

function emptyTotals(): AiUsageTotals {
  return { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 0, costUsd: 0, platformKeyCostUsd: 0 };
}

function add(totals: AiUsageTotals, row: AiUsageRow): void {
  const cacheRead = row.cache_read_tokens ?? 0;
  const cacheCreation = row.cache_creation_tokens ?? 0;
  totals.calls++;
  totals.inputTokens += row.input_tokens;
  totals.outputTokens += row.output_tokens;
  totals.cacheReadTokens += cacheRead;
  totals.cacheCreationTokens += cacheCreation;
  totals.totalTokens += row.input_tokens + row.output_tokens + cacheRead + cacheCreation;
  // numeric kommer som tekst fra PostgREST.
  const cost = Number(row.cost_usd ?? 0);
  totals.costUsd += cost;
  if (row.key_source === "platform") totals.platformKeyCostUsd += cost;
}

function bucket<K extends Record<string, string>>(map: Map<string, AiUsageTotals & K>, keys: K): AiUsageTotals & K {
  const id = Object.values(keys).join("|");
  let entry = map.get(id);
  if (!entry) map.set(id, (entry = { ...emptyTotals(), ...keys }));
  return entry;
}

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
// Prisen afrundes først til sidst, så summen ikke får afrundingsfejl.
const rounded = <T extends AiUsageTotals>(entries: Iterable<T>): T[] => [...entries].map((e) => ({ ...e, costUsd: round6(e.costUsd), platformKeyCostUsd: round6(e.platformKeyCostUsd) }));

// De seneste `months` kalendermåneder (UTC) til og med nu.
export function monthsRange(months: number, now = new Date()): { start: Date; end: Date; months: string[] } {
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (months - 1), 1));
  const keys: string[] = [];
  for (let i = 0; i < months; i++) keys.push(new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + i, 1)).toISOString().slice(0, 7));
  return { start, end: now, months: keys };
}

// Kalendermånederne (YYYY-MM), som [start, end) dækker.
function monthKeys(start: Date, end: Date): string[] {
  const keys: string[] = [];
  for (let m = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1)); m < end; m.setUTCMonth(m.getUTCMonth() + 1)) {
    keys.push(m.toISOString().slice(0, 7));
  }
  return keys;
}

export function previousPeriod(start: Date, end: Date): { start: Date; end: Date } {
  const monthStart = start.getUTCDate() === 1 && start.getTime() % 86_400_000 === 0;
  if (monthStart) {
    const months = monthKeys(start, end).length;
    return { start: new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() - months, 1)), end: start };
  }
  return { start: new Date(start.getTime() - (end.getTime() - start.getTime())), end: start };
}

async function emailsFor(userIds: string[]): Promise<Map<string, string>> {
  if (!userIds.length) return new Map();
  const { data, error } = await supabase().from("users").select("id, email").in("id", userIds);
  if (error) throw new Error(`Kunne ikke hente brugere: ${error.message}`);
  return new Map((data ?? []).map((row) => [row.id as string, row.email as string]));
}

export async function availableMonths(): Promise<string[]> {
  const { data, error } = await supabase().rpc("ai_usage_months");
  if (error) throw new Error(`Kunne ikke hente måneder med AI-forbrug: ${error.message}`);
  return ((data ?? []) as (string | { ai_usage_months: string })[]).map((row) => (typeof row === "string" ? row : row.ai_usage_months));
}

export async function getAiUsageReport(filters: AiUsageFilters = {}, now = new Date()): Promise<AiUsageReport> {
  const range = filters.start && filters.end ? { start: filters.start, end: filters.end } : monthsRange(filters.months ?? 2, now);
  const previous = previousPeriod(range.start, range.end);
  const [allRows, months] = await Promise.all([fetchRows(previous.start, range.end, filters), availableMonths()]);
  const inPeriod = (row: AiUsageRow) => new Date(row.created_at) >= range.start;
  const periodRows = allRows.filter(inPeriod);
  const matches = (row: AiUsageRow) => !filters.model || row.model === filters.model;
  const rows = periodRows.filter(matches);

  const monthly = new Map<string, AiUsageTotals & { orgId: string; month: string }>();
  const byTask = new Map<string, AiUsageTotals & { orgId: string; month: string; taskType: string }>();
  const daily = new Map<string, AiUsageTotals & { orgId: string; date: string }>();
  const byModel = new Map<string, AiUsageTotals & { model: string }>();
  const byUser = new Map<string, AiUsageTotals & { orgId: string; userId: string }>();
  const lastActive = new Map<string, string>();
  for (const row of rows) {
    const date = new Date(row.created_at).toISOString().slice(0, 10);
    const month = date.slice(0, 7);
    add(bucket(monthly, { orgId: row.org_id, month }), row);
    add(bucket(byTask, { orgId: row.org_id, month, taskType: row.task_type }), row);
    add(bucket(daily, { orgId: row.org_id, date }), row);
    add(bucket(byModel, { model: row.model }), row);
    // Baggrundsjobs har ingen bruger; de samles under "" og vises som null.
    add(bucket(byUser, { orgId: row.org_id, userId: row.user_id ?? "" }), row);
    const userKey = `${row.org_id}|${row.user_id ?? ""}`;
    if (row.created_at > (lastActive.get(userKey) ?? "")) lastActive.set(userKey, row.created_at);
  }
  const previousByOrg = new Map<string, AiUsageTotals & { orgId: string }>();
  for (const row of allRows) if (!inPeriod(row) && matches(row)) add(bucket(previousByOrg, { orgId: row.org_id }), row);

  const emails = await emailsFor([...new Set(rows.map((r) => r.user_id).filter((id): id is string => Boolean(id)))]);
  const byCost = <T extends AiUsageTotals>(a: T, b: T) => b.costUsd - a.costUsd;
  return {
    start: range.start.toISOString(),
    end: range.end.toISOString(),
    months: monthKeys(range.start, range.end),
    previous: { start: previous.start.toISOString(), end: previous.end.toISOString(), byOrg: rounded(previousByOrg.values()) },
    monthly: rounded(monthly.values()),
    byTask: rounded(byTask.values()).sort((a, b) => byCost(a, b) || a.taskType.localeCompare(b.taskType)),
    daily: rounded(daily.values()).sort((a, b) => a.date.localeCompare(b.date)),
    byModel: rounded(byModel.values()).sort((a, b) => byCost(a, b) || a.model.localeCompare(b.model)),
    byUser: rounded(byUser.values())
      .map(({ userId, ...user }) => ({
        ...user,
        userId: userId || null,
        email: userId ? (emails.get(userId) ?? null) : null,
        lastActiveAt: lastActive.get(`${user.orgId}|${userId}`)!,
      }))
      .sort((a, b) => byCost(a, b) || (a.email ?? "").localeCompare(b.email ?? "")),
    availableModels: [...new Set(periodRows.map((r) => r.model))].sort(),
    availableMonths: months,
    filters: { model: filters.model ?? null, orgId: filters.orgId ?? null, userId: filters.userId ?? null },
  };
}

// Navne til tabellen, også for organisationer uden forbrug.
export async function listOrganizationNames(): Promise<{ id: string; name: string; active: boolean }[]> {
  const { data, error } = await supabase().from("organizations").select("id, name, active").order("name");
  if (error) throw new Error(`Kunne ikke hente organisationer: ${error.message}`);
  return (data ?? []).map((row) => ({ id: row.id as string, name: row.name as string, active: row.active !== false }));
}

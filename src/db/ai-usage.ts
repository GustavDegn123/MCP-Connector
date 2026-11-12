import { supabase } from "./supabase.js";

// Læsning af ai_usage_logs (supabase/029_ai_usage_logs.sql) til platform admins AI Usage-side (GET /api/admin/ai-usage).
// Rækkerne skrives af services/usage-tracking.ts. Måneder og dage er i UTC, som den øvrige forbrugsstatistik (db/usage.ts).

interface AiUsageRow {
  org_id: string;
  task_type: string;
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

export interface AiUsageReport {
  start: string;
  end: string;
  // "YYYY-MM", ældste først; sidste er indeværende måned.
  months: string[];
  monthly: (AiUsageTotals & { orgId: string; month: string })[];
  byTask: (AiUsageTotals & { orgId: string; month: string; taskType: string })[];
  // Kun dage med forbrug.
  daily: (AiUsageTotals & { orgId: string; date: string })[];
}

const PAGE_SIZE = 1000;
const COLUMNS = "org_id, task_type, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, cost_usd, key_source, created_at";

// Supabase returnerer højst 1000 rækker ad gangen, så perioden hentes side for side.
async function fetchRows(start: Date, end: Date): Promise<AiUsageRow[]> {
  const rows: AiUsageRow[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase()
      .from("ai_usage_logs")
      .select(COLUMNS)
      .gte("created_at", start.toISOString())
      .lt("created_at", end.toISOString())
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

export async function getAiUsageReport(months: number, now = new Date()): Promise<AiUsageReport> {
  const range = monthsRange(months, now);
  const rows = await fetchRows(range.start, range.end);
  const monthly = new Map<string, AiUsageTotals & { orgId: string; month: string }>();
  const byTask = new Map<string, AiUsageTotals & { orgId: string; month: string; taskType: string }>();
  const daily = new Map<string, AiUsageTotals & { orgId: string; date: string }>();
  for (const row of rows) {
    const date = new Date(row.created_at).toISOString().slice(0, 10);
    const month = date.slice(0, 7);
    add(bucket(monthly, { orgId: row.org_id, month }), row);
    add(bucket(byTask, { orgId: row.org_id, month, taskType: row.task_type }), row);
    add(bucket(daily, { orgId: row.org_id, date }), row);
  }
  return {
    start: range.start.toISOString(),
    end: range.end.toISOString(),
    months: range.months,
    monthly: rounded(monthly.values()),
    byTask: rounded(byTask.values()).sort((a, b) => b.costUsd - a.costUsd || a.taskType.localeCompare(b.taskType)),
    daily: rounded(daily.values()).sort((a, b) => a.date.localeCompare(b.date)),
  };
}

// Navne til tabellen, også for organisationer uden forbrug.
export async function listOrganizationNames(): Promise<{ id: string; name: string; active: boolean }[]> {
  const { data, error } = await supabase().from("organizations").select("id, name, active").order("name");
  if (error) throw new Error(`Kunne ikke hente organisationer: ${error.message}`);
  return (data ?? []).map((row) => ({ id: row.id as string, name: row.name as string, active: row.active !== false }));
}

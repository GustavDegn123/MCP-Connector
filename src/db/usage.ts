import { supabase } from "./supabase.js";

// Hver række er enten et Anthropic API-kald (model + tokens) eller et tool-kald (tool_name, ingen model eller tokens).
// Salgsagentens API-kald har både model og tool_name ("inbox-scan") og tæller som API-kald med tokens.
// user_id er brugerens email, som i conversations.

export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  apiCalls: number;
  toolCalls: number;
}

export interface UsageReport {
  startDate: string;
  endDate: string;
  totals: UsageTotals;
  // Én post per UTC-dag i perioden, også dage uden forbrug.
  daily: (UsageTotals & { date: string })[];
  tools: { toolName: string; calls: number }[];
  // Forbrug pr. bruger (email) i perioden, flest tokens først.
  users: (UsageTotals & { userId: string; estimatedCostUsd: number })[];
}

export interface UsageSummary {
  month: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  apiCalls: number;
  estimatedCostUsd: number;
  topTools: { toolName: string; calls: number }[];
}

interface UsageRow {
  user_id: string;
  org_id: string | null;
  tool_name: string | null;
  model: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  created_at: string;
}

// USD per million tokens (input, output). Første match vinder, så specifikke versioner står før familien: Haiku 4.5 har sin
// egen pris, og alle andre Haiku-modeller (5.5 og daterede snapshots) falder tilbage til Haiku 5.5's pris.
// Eksempel: 1.000.000 input + 200.000 output koster 2,00 USD på claude-haiku-4-5 og 0,20 USD på claude-haiku-5-5.
// usage_log har ikke cache-tokens for sig (chatten lægger dem i input_tokens), så cachen prissættes ikke separat her;
// den præcise pris står i ai_usage_logs (services/model-config.ts: costUsd).
const PRICES: { match: string; input: number; output: number }[] = [
  { match: "haiku-4-5", input: 1, output: 5 },
  { match: "haiku", input: 0.1, output: 0.5 },
  { match: "sonnet", input: 2, output: 10 },
  { match: "opus", input: 4, output: 20 },
];

export function estimateCostUsd(model: string | null, inputTokens: number, outputTokens: number): number {
  const price = model ? PRICES.find((p) => model.includes(p.match)) : undefined;
  if (!price) return 0;
  return (inputTokens * price.input + outputTokens * price.output) / 1_000_000;
}

const PAGE_SIZE = 1000;
const ROW_COLUMNS = "user_id, org_id, tool_name, model, input_tokens, output_tokens, created_at";

// Logning må aldrig vælte chatten; fejl skrives til loggen og sluges.
export async function logUsage(userId: string, orgId: string | null, toolName: string | null, model: string | null, inputTokens = 0, outputTokens = 0): Promise<void> {
  try {
    const { error } = await supabase().from("usage_log").insert({
      user_id: userId,
      org_id: orgId,
      tool_name: toolName,
      model,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
    });
    if (error) console.error(`Kunne ikke logge forbrug: ${error.message}`);
  } catch (err) {
    console.error("Kunne ikke logge forbrug:", err instanceof Error ? err.message : err);
  }
}

// Supabase returnerer højst 1000 rækker ad gangen, så perioden hentes side for side.
async function fetchRows(filter: { column: "org_id" | "user_id"; value: string } | null, start: Date, end: Date): Promise<UsageRow[]> {
  const rows: UsageRow[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    let query = supabase().from("usage_log").select(ROW_COLUMNS).gte("created_at", start.toISOString()).lt("created_at", end.toISOString());
    if (filter) query = query.eq(filter.column, filter.value);
    const { data, error } = await query.order("created_at").order("id").range(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(`Kunne ikke hente forbrug: ${error.message}`);
    rows.push(...((data ?? []) as UsageRow[]));
    if ((data ?? []).length < PAGE_SIZE) return rows;
  }
}

function emptyTotals(): UsageTotals {
  return { inputTokens: 0, outputTokens: 0, totalTokens: 0, apiCalls: 0, toolCalls: 0 };
}

// En række med model er et API-kald, også når tool_name er sat (salgsagenten); tokens tælles altid med.
const isApiCall = (row: UsageRow) => row.model !== null || !row.tool_name;

function addRow(totals: UsageTotals, row: UsageRow): void {
  const input = row.input_tokens ?? 0;
  const output = row.output_tokens ?? 0;
  totals.inputTokens += input;
  totals.outputTokens += output;
  totals.totalTokens += input + output;
  if (isApiCall(row)) totals.apiCalls++;
  else totals.toolCalls++;
}

function dayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function toolRanking(rows: UsageRow[], limit?: number): { toolName: string; calls: number }[] {
  const counts = new Map<string, number>();
  for (const row of rows) if (row.tool_name && !isApiCall(row)) counts.set(row.tool_name, (counts.get(row.tool_name) ?? 0) + 1);
  return [...counts]
    .map(([toolName, calls]) => ({ toolName, calls }))
    .sort((a, b) => b.calls - a.calls || a.toolName.localeCompare(b.toolName))
    .slice(0, limit);
}

function buildReport(rows: UsageRow[], start: Date, end: Date): UsageReport {
  const totals = emptyTotals();
  const daily = new Map<string, UsageTotals>();
  for (let day = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate())); day < end; day.setUTCDate(day.getUTCDate() + 1)) {
    daily.set(dayKey(day), emptyTotals());
  }
  for (const row of rows) {
    addRow(totals, row);
    const bucket = daily.get(dayKey(new Date(row.created_at)));
    if (bucket) addRow(bucket, row);
  }
  return {
    startDate: start.toISOString(),
    endDate: end.toISOString(),
    totals,
    daily: [...daily].map(([date, day]) => ({ date, ...day })),
    tools: toolRanking(rows),
    users: usageByUser(rows),
  };
}

function usageByUser(rows: UsageRow[]): UsageReport["users"] {
  const byUser = new Map<string, UsageTotals & { cost: number }>();
  for (const row of rows) {
    let entry = byUser.get(row.user_id);
    if (!entry) byUser.set(row.user_id, (entry = { ...emptyTotals(), cost: 0 }));
    addRow(entry, row);
    if (isApiCall(row)) entry.cost += estimateCostUsd(row.model, row.input_tokens ?? 0, row.output_tokens ?? 0);
  }
  return [...byUser]
    .map(([userId, { cost, ...totals }]) => ({ userId, ...totals, estimatedCostUsd: Math.round(cost * 100) / 100 }))
    .sort((a, b) => b.totalTokens - a.totalTokens || a.userId.localeCompare(b.userId));
}

export async function getOrgUsage(orgId: string, startDate: Date, endDate: Date): Promise<UsageReport> {
  return buildReport(await fetchRows({ column: "org_id", value: orgId }, startDate, endDate), startDate, endDate);
}

export async function getUserUsage(userId: string, startDate: Date, endDate: Date): Promise<UsageReport> {
  return buildReport(await fetchRows({ column: "user_id", value: userId }, startDate, endDate), startDate, endDate);
}

// Indeværende kalendermåned (UTC) til og med nu.
export function currentMonthRange(now = new Date()): { start: Date; end: Date } {
  return { start: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)), end: now };
}

function summarize(rows: UsageRow[], start: Date): UsageSummary {
  const totals = emptyTotals();
  let cost = 0;
  for (const row of rows) {
    addRow(totals, row);
    if (isApiCall(row)) cost += estimateCostUsd(row.model, row.input_tokens ?? 0, row.output_tokens ?? 0);
  }
  return {
    month: start.toISOString().slice(0, 7),
    inputTokens: totals.inputTokens,
    outputTokens: totals.outputTokens,
    totalTokens: totals.totalTokens,
    apiCalls: totals.apiCalls,
    estimatedCostUsd: Math.round(cost * 100) / 100,
    topTools: toolRanking(rows, 5),
  };
}

export async function getOrgUsageSummary(orgId: string): Promise<UsageSummary> {
  const { start, end } = currentMonthRange();
  return summarize(await fetchRows({ column: "org_id", value: orgId }, start, end), start);
}

// Platformens samlede forbrug denne måned, også fordelt per organisation (orgId null = brugere uden org).
export async function getPlatformUsageSummary(): Promise<UsageSummary & { organizations: (UsageSummary & { orgId: string | null })[] }> {
  const { start, end } = currentMonthRange();
  const rows = await fetchRows(null, start, end);
  const byOrg = new Map<string | null, UsageRow[]>();
  for (const row of rows) {
    const list = byOrg.get(row.org_id);
    if (list) list.push(row);
    else byOrg.set(row.org_id, [row]);
  }
  return {
    ...summarize(rows, start),
    organizations: [...byOrg]
      .map(([orgId, orgRows]) => ({ orgId, ...summarize(orgRows, start) }))
      .sort((a, b) => b.totalTokens - a.totalTokens),
  };
}

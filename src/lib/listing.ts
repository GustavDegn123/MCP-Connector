import { DEFAULT_TIME_ZONE } from "./format.js";

// Fælles for de læsende sagsstyrings-connectors (Ordrestyring, Minuba), der henter hele lister og selv filtrerer, søger,
// summerer og paginerer, så demo mode og live svarer ens. Datoer er YYYY-MM-DD i dansk tid.

const DAY_MS = 86_400_000;

export function danishDate(date: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: DEFAULT_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

export const today = () => danishDate(new Date());

// Midnat dansk tid for dagen (YYYY-MM-DD) som tidspunkt, fx til "godkendt i dag" mod tidsstempler i UTC.
export function danishMidnight(day: string): Date {
  const noon = new Date(`${day}T12:00:00Z`);
  const offset = new Intl.DateTimeFormat("en-US", { timeZone: DEFAULT_TIME_ZONE, timeZoneName: "longOffset" }).formatToParts(noon).find((p) => p.type === "timeZoneName")?.value.replace("GMT", "") || "+00:00";
  return new Date(`${day}T00:00:00${offset}`);
}

export const addDays = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
export const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
export const isWeekday = (day: string) => ![0, 6].includes(new Date(`${day}T00:00:00Z`).getUTCDay());

export function weekdays(from: string, to: string): string[] {
  const days: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) if (isWeekday(d)) days.push(d);
  return days;
}

// Mandag i ugen, og ISO-ugenummeret (fx 2026-W46).
export function mondayOf(day: string): string {
  const weekday = (new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7;
  return addDays(day, -weekday);
}

export function isoWeek(day: string): string {
  const thursday = addDays(mondayOf(day), 3);
  const yearStart = `${thursday.slice(0, 4)}-01-01`;
  return `${thursday.slice(0, 4)}-W${String(Math.floor(daysBetween(yearStart, thursday) / 7) + 1).padStart(2, "0")}`;
}

export const inPeriod = (day: string | null, { fromDate, toDate }: { fromDate?: string; toDate?: string }) =>
  (!fromDate || (day !== null && day.slice(0, 10) >= fromDate)) && (!toDate || (day !== null && day.slice(0, 10) <= toDate));

export const round2 = (n: number) => Math.round(n * 100) / 100;
export const sum = <T>(items: T[], value: (item: T) => number) => round2(items.reduce((s, item) => s + value(item), 0));
export const byId = <T extends { id: number }>(items: T[]) => new Map(items.map((item) => [item.id, item]));

// Alle ord i søgeteksten skal findes i et af felterne; telefonnumre sammenlignes uden mellemrum.
export function matches(fields: (string | number | null | undefined)[], text: string | undefined): boolean {
  if (!text) return true;
  const haystack = fields.filter((f) => f !== null && f !== undefined).join(" ").toLowerCase();
  const compact = haystack.replace(/\s+/g, "");
  return text.toLowerCase().split(/\s+/).filter(Boolean).every((word) => haystack.includes(word) || compact.includes(word));
}

export function paged<T>(items: T[], { limit, offset }: { limit: number; offset: number }): Record<string, unknown> {
  const slice = items.slice(offset, offset + limit);
  return { total: items.length, count: slice.length, offset, ...(offset + limit < items.length ? { nextOffset: offset + limit } : {}), items: slice };
}

// --- Retries ved 429/503 ---

const MAX_RETRY_WAIT_MS = 60_000;

// Retry-After er sekunder eller en HTTP-dato; uden header bruges eksponentiel backoff (1, 2, 4 s). Højst 60 s.
export function retryDelayMs(header: string | null, attempt: number, now = Date.now()): number {
  const fallback = 1000 * 2 ** attempt;
  if (!header) return fallback;
  const seconds = Number(header);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - now;
  return Number.isFinite(ms) ? Math.min(Math.max(ms, 0), MAX_RETRY_WAIT_MS) : fallback;
}

export const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

import * as z from "zod/v4";
import type { ConnectorTool, ToolContext } from "../../tools/types.js";
import { DEFAULT_TIME_ZONE, formatGraphTime } from "../../lib/format.js";
import { enabledPersonalConnectors, getConnectorStatus, getUserByEmail } from "../../db/users.js";
import { mailTools } from "../microsoft/mail.js";
import { calendarTools } from "../microsoft/calendar.js";
import { onedriveTools } from "../microsoft/onedrive.js";
import { contactsTools } from "../microsoft/contacts.js";
import { gmailTools } from "../google/gmail.js";
import { driveTools } from "../google/drive.js";
import { googleContactsTools } from "../google/contacts.js";
import { searchGoogleEventsBetween } from "../google/calendar.js";
import { withGoogleClient } from "../google/auth.js";
import { slackTools } from "../slack/tools.js";
import { createEconomicClient, escapeFilterValue, getEconomicTokens } from "../economic/auth.js";
import { type CustomerSummary, formatDkk, formatEconomicDate, loadCustomerSummary } from "../economic/customer-summary.js";
import { dineroTools } from "../dinero/tools.js";

// search_everywhere: søger på tværs af brugerens forbundne systemer og samler resultaterne i ét overblik.
// Genbruger de eksisterende tools (og deres auth/org-tjek), så ingen API-kald er duplikeret her.

const SYSTEMS = ["economic", "dinero", "outlook", "google", "slack"] as const;

export const SYSTEM_NAMES: Record<SystemKey, string> = {
  economic: "e-conomic",
  dinero: "Dinero",
  outlook: "Microsoft 365",
  google: "Google Workspace",
  slack: "Slack",
};

const TIMEFRAMES = { week: 7, month: 30, "3months": 90, year: 365, all: undefined } as const;
const TIMEFRAME_NAMES: Record<keyof typeof TIMEFRAMES, string> = {
  week: "seneste uge",
  month: "seneste måned",
  "3months": "seneste 3 måneder",
  year: "seneste år",
  all: "hele historikken",
};
// Kalendere søges også fremad (kommende møder); "all" begrænses til to år hver vej.
const ALL_CALENDAR_DAYS = 730;

const SEARCH_TIMEOUT_MS = 10_000;
const MAX_ITEMS = 10;
const MAX_CONTACTS = 5;
const MAX_CUSTOMERS = 2;
const MIN_QUERY_LENGTH = 3;

export type SystemKey = (typeof SYSTEMS)[number];

export const searchEverywhereSchema = z.object({
  query: z.string().trim().min(1).max(200).describe("Søgeord: kundenavn, person, projektnavn eller emne"),
  timeframe: z.enum(["week", "month", "3months", "year", "all"]).default("3months")
    .describe("Tidsrum for mails, møder og Slack (default 3months)"),
  systems: z.array(z.enum(SYSTEMS)).min(1).optional()
    .describe("Begræns til bestemte systemer: economic, dinero, outlook, google, slack. Udelad for at søge i alle"),
});

// --- Resultattyper ---

// preview og url bruges af Dokumenter-modulet (/api/search); toolets tekstsvar bruger dem ikke.
export interface Email { source: string; date?: string; subject: string; from?: string; preview?: string; url?: string }
export interface CalendarEvent { source: string; start?: string; end?: string; allDay?: boolean; title: string }
export interface DriveFile { source: string; name: string; modified?: string; folder?: boolean; url?: string }
export interface Contact { source: string; name?: string; email?: string; company?: string }
export interface SlackMessage { channel?: string; time?: string; text: string; url?: string }
export interface EconomicResult { summaries: CustomerSummary[]; otherMatches: string[] }
export interface DineroContact { name: string; email?: string; city?: string }
// total er inkl. moms i fakturaens valuta; status er Dineros (Draft, Booked, Paid, OverPaid, Overdue).
export interface DineroInvoice { number?: number; contact?: string; date?: string; status?: string; total?: number; currency?: string; description?: string }
export interface DineroResult { contacts: DineroContact[]; invoices: DineroInvoice[] }

export interface Results {
  economic?: EconomicResult;
  dinero?: DineroResult;
  emails: Email[];
  events: CalendarEvent[];
  files: DriveFile[];
  contacts: Contact[];
  slack: SlackMessage[];
}

// En delsøgning: hvilket system den hører til, hvad den hedder i fejlbeskeder, og hvordan den lægger sine fund i results.
interface Search {
  system: SystemKey;
  label: string;
  run: () => Promise<number>;
}

class SearchTimeout extends Error {}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new SearchTimeout()), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// Tools returnerer JSON, eller en tekst som "Ingen mails matcher …" når intet findes. Andre tekster er fejl
// (fx en udløbet forbindelse) og kastes, så de rapporteres under systemet.
function parseToolOutput(output: string): any {
  try {
    return JSON.parse(output);
  } catch {
    if (/^Ingen\b/.test(output.trim())) return null;
    throw new Error(output.trim());
  }
}

async function runTool(tools: ConnectorTool[], name: string, ctx: ToolContext, input: unknown): Promise<any> {
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw new Error(`Tool ${name} findes ikke`);
  return parseToolOutput(await tool.run(ctx, input));
}

// --- Datoer ---

const isoDay = (date: Date) => new Intl.DateTimeFormat("sv-SE", { timeZone: DEFAULT_TIME_ZONE }).format(date);

// "Nu" som vægur i dansk tid (YYYY-MM-DDTHH:MM), samme form som kalendernes starttider.
function nowWallClock(): string {
  const parts = new Intl.DateTimeFormat("sv-SE", { timeZone: DEFAULT_TIME_ZONE, dateStyle: "short", timeStyle: "short" }).format(new Date());
  return parts.replace(" ", "T");
}

// Kalendertider kommer som vægur i dansk tid ("2026-10-10T09:00:00" eller "2026-10-10" for heldagsbegivenheder);
// de formateres uden tidszoneomregning.
function wallClockDate(value: string): Date {
  const [y, m, d, h = "0", min = "0"] = value.match(/\d+/g) ?? [];
  return new Date(Date.UTC(Number(y), Number(m) - 1, Number(d), Number(h), Number(min)));
}

const eventDayFormat = new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const eventTimeFormat = new Intl.DateTimeFormat("da-DK", { hour: "2-digit", minute: "2-digit", timeZone: "UTC" });

export function formatEventStart(e: CalendarEvent): string {
  if (!e.start) return "Ukendt tidspunkt";
  const date = wallClockDate(e.start);
  return e.allDay ? eventDayFormat.format(date) : `${eventDayFormat.format(date)} kl. ${eventTimeFormat.format(date)}`;
}

function formatDuration(e: CalendarEvent): string | undefined {
  if (e.allDay) return "hele dagen";
  if (!e.start || !e.end) return undefined;
  const minutes = Math.round((wallClockDate(e.end).getTime() - wallClockDate(e.start).getTime()) / 60_000);
  if (minutes <= 0) return undefined;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return [hours ? `${hours} t` : "", rest ? `${rest} min` : ""].filter(Boolean).join(" ");
}

function preview(text: string | undefined, max = 120): string {
  const clean = (text ?? "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
// "a, b eller c"
const orList = (items: string[]) => (items.length > 1 ? `${items.slice(0, -1).join(", ")} eller ${items.at(-1)}` : (items[0] ?? ""));

// --- Søgningerne pr. system ---

function buildSearches(ctx: ToolContext, systems: SystemKey[], query: string, days: number | undefined, results: Results): Search[] {
  const since = days ? new Date(Date.now() - days * 86_400_000) : undefined;
  const sinceDay = since ? isoDay(since) : undefined;
  const calendarDays = days ?? ALL_CALENDAR_DAYS;
  const searches: Search[] = [];
  const add = (system: SystemKey, label: string, run: () => Promise<number>) => {
    if (systems.includes(system)) searches.push({ system, label, run });
  };

  add("economic", "kunder", async () => {
    const tokens = await getEconomicTokens(ctx.userId);
    if (!tokens) throw new Error("Ingen e-conomic-forbindelse.");
    const client = createEconomicClient(tokens);
    const page = await client.getPage<{ customerNumber: number; name: string }>("/customers", {
      pagesize: 10,
      filter: `name$like:*${escapeFilterValue(query)}*`,
    });
    const matches = page.collection;
    const summaries = await Promise.all(matches.slice(0, MAX_CUSTOMERS).map((c) => loadCustomerSummary(client, c.customerNumber)));
    results.economic = { summaries, otherMatches: matches.slice(MAX_CUSTOMERS).map((c) => `${c.name} (#${c.customerNumber})`) };
    return matches.length;
  });

  // Dinero: kontakter på navn og fakturaer med fritekst (nummer, kunde, beskrivelse, beløb) inden for tidsrummet.
  const dinero: DineroResult = { contacts: [], invoices: [] };
  if (systems.includes("dinero")) results.dinero = dinero;

  add("dinero", "kontakter", async () => {
    const data = await runTool(dineroTools, "dinero_list_contacts", ctx, { search: query, pageSize: MAX_CONTACTS });
    const found = (data?.items ?? []).map((c: any): DineroContact => ({ name: c.name, email: c.email, city: c.city }));
    dinero.contacts.push(...found);
    return found.length;
  });

  add("dinero", "fakturaer", async () => {
    const period = sinceDay ? { startDate: sinceDay, endDate: isoDay(new Date()) } : {};
    const data = await runTool(dineroTools, "dinero_list_invoices", ctx, { search: query, pageSize: MAX_ITEMS, ...period });
    const found = (data?.items ?? []).map((i: any): DineroInvoice => ({
      number: i.number,
      contact: i.contact?.name,
      date: i.date,
      status: i.status,
      total: i.totalInclVat,
      currency: i.currency,
      description: i.description,
    }));
    dinero.invoices.push(...found);
    return found.length;
  });

  // Graph $search kan ikke kombineres med datofilter, så der hentes lidt flere og filtreres her (nyeste først).
  add("outlook", "mail", async () => {
    const messages: any[] = (await runTool(mailTools, "search_messages", ctx, { query, top: 25 })) ?? [];
    const found = messages
      .filter((m) => !since || (m.received && new Date(m.received) >= since))
      .slice(0, MAX_ITEMS)
      .map((m): Email => ({ source: "Outlook", date: formatGraphTime(m.received), subject: m.subject || "(intet emne)", from: m.from, preview: preview(m.preview, 200) }));
    results.emails.push(...found);
    return found.length;
  });

  add("outlook", "kalender", async () => {
    const events: any[] = (await runTool(calendarTools, "search_events", ctx, { query, top: 25 })) ?? [];
    const found = events
      .filter((e) => !sinceDay || (e.start && e.start.slice(0, 10) >= sinceDay))
      .map((e): CalendarEvent => ({ source: "Outlook", start: e.start, end: e.end, allDay: e.isAllDay, title: e.subject || "(uden titel)" }));
    results.events.push(...found);
    return found.length;
  });

  add("outlook", "OneDrive", async () => {
    const files: any[] = (await runTool(onedriveTools, "search_files", ctx, { query, top: MAX_ITEMS })) ?? [];
    const found = files.map((f): DriveFile => ({ source: "OneDrive", name: f.name, modified: f.modified, folder: f.type === "mappe", url: f.webUrl }));
    results.files.push(...found);
    return found.length;
  });

  add("outlook", "kontakter", async () => {
    const data = await runTool(contactsTools, "list_contacts", ctx, { search: query, top: MAX_CONTACTS });
    const contacts: any[] = Array.isArray(data) ? data : (data?.contacts ?? []);
    const found = contacts.map((c): Contact => ({ source: "Outlook", name: c.name, email: c.emails?.[0], company: c.company }));
    results.contacts.push(...found);
    return found.length;
  });

  add("google", "Gmail", async () => {
    // Gmails egen søgesyntaks; after: er inklusiv og respekterer tidsrummet direkte.
    const q = `"${query.replace(/"/g, "")}"${sinceDay ? ` after:${sinceDay.replace(/-/g, "/")}` : ""}`;
    const messages: any[] = (await runTool(gmailTools, "search_gmail", ctx, { query: q, maxResults: MAX_ITEMS })) ?? [];
    const found = messages.map((m): Email => ({
      source: "Gmail",
      date: m.date,
      subject: m.subject || "(intet emne)",
      from: m.from,
      preview: preview(m.snippet, 200),
      url: m.id ? `https://mail.google.com/mail/#all/${encodeURIComponent(m.id)}` : undefined,
    }));
    results.emails.push(...found);
    return found.length;
  });

  add("google", "Google Kalender", async () => {
    const now = Date.now();
    const output = await withGoogleClient(ctx.userId, async (auth) =>
      JSON.stringify(await searchGoogleEventsBetween(auth, query, new Date(now - calendarDays * 86_400_000), new Date(now + calendarDays * 86_400_000))),
    );
    const events: any[] = parseToolOutput(output) ?? [];
    const found = events.map((e): CalendarEvent => ({ source: "Google", start: e.start, end: e.end, allDay: e.allDay, title: e.summary || "(uden titel)" }));
    results.events.push(...found);
    return found.length;
  });

  add("google", "Drive", async () => {
    const files: any[] = (await runTool(driveTools, "search_google_drive", ctx, { query, maxResults: MAX_ITEMS })) ?? [];
    const found = files.map((f): DriveFile => ({ source: "Drive", name: f.name, modified: f.modified, folder: f.type === "mappe", url: f.webViewLink }));
    results.files.push(...found);
    return found.length;
  });

  add("google", "Google-kontakter", async () => {
    const contacts: any[] = (await runTool(googleContactsTools, "list_google_contacts", ctx, { query, maxResults: MAX_CONTACTS })) ?? [];
    const found = contacts.map((c): Contact => ({ source: "Google", name: c.name, email: c.emails?.[0], company: c.company }));
    results.contacts.push(...found);
    return found.length;
  });

  add("slack", "beskeder", async () => {
    // Slacks after: er eksklusiv, så dagen før medtages.
    const after = since ? ` after:${isoDay(new Date(since.getTime() - 86_400_000))}` : "";
    const data = await runTool(slackTools, "search_slack", ctx, { query: `${query}${after}`, count: MAX_ITEMS });
    const found = (data?.matches ?? []).map((m: any): SlackMessage => ({ channel: m.channel, time: m.time, text: preview(m.text), url: m.permalink }));
    results.slack.push(...found);
    return found.length;
  });

  return searches;
}

// --- Formatering ---

function formatEconomic(economic: EconomicResult): string[] {
  const lines = ["E-CONOMIC"];
  for (const s of economic.summaries) {
    const { customer } = s;
    lines.push(`Kunde: ${customer.name} (#${customer.customerNumber})${customer.barred ? " – spærret" : ""}`);
    if (!s.latestInvoice) {
      lines.push("Ny kunde, ingen faktureringshistorik endnu.");
    } else {
      lines.push(
        `Udestående: ${formatDkk(s.unpaidSum)} DKK (${plural(s.overdueCount, "forfalden faktura", "forfaldne fakturaer")})`,
        `Seneste faktura: ${formatEconomicDate(s.latestInvoice.date)}, ${formatDkk(s.latestInvoice.amount)} DKK`,
        `Betalingsvurdering: ${s.assessment}`,
      );
    }
    lines.push("");
  }
  if (economic.otherMatches.length) {
    lines.push(`Andre kunder der matcher: ${economic.otherMatches.join(", ")} (brug customer_summary for detaljer)`, "");
  }
  return lines;
}

export const DINERO_STATUS_NAMES: Record<string, string> = { Draft: "kladde", Booked: "ikke betalt", Paid: "betalt", OverPaid: "overbetalt", Overdue: "forfalden" };

export function formatDineroInvoice(i: DineroInvoice): string {
  const amount = typeof i.total === "number" ? `${formatDkk(i.total)} ${i.currency || "DKK"}` : null;
  return [i.number ? `Faktura ${i.number}` : "Fakturakladde", i.contact, i.date, amount, i.status ? DINERO_STATUS_NAMES[i.status] ?? i.status : null].filter(Boolean).join(" · ");
}

function nextMeeting(events: CalendarEvent[]): CalendarEvent | undefined {
  const now = nowWallClock();
  return events
    .filter((e) => e.start && (e.allDay ? e.start.slice(0, 10) >= now.slice(0, 10) : e.start.slice(0, 16) >= now))
    .sort((a, b) => a.start!.localeCompare(b.start!))[0];
}

// Kommende møder først (tidligst først), derefter tidligere møder (nyeste først).
function sortEvents(events: CalendarEvent[]): CalendarEvent[] {
  const now = nowWallClock();
  const upcoming = events.filter((e) => e.start && e.start.slice(0, 16) >= now).sort((a, b) => a.start!.localeCompare(b.start!));
  const past = events.filter((e) => !upcoming.includes(e)).sort((a, b) => (b.start ?? "").localeCompare(a.start ?? ""));
  return [...upcoming, ...past];
}

function highlights(results: Results, next: CalendarEvent | undefined): string {
  const parts: string[] = [];
  const summaries = results.economic?.summaries ?? [];
  const overdue = summaries.reduce((sum, s) => sum + s.overdueCount, 0);
  const overdueSum = summaries.reduce((sum, s) => sum + s.overdueSum, 0);
  const unpaid = summaries.reduce((sum, s) => sum + s.unpaidCount, 0);
  if (overdue) parts.push(`${plural(overdue, "forfalden faktura", "forfaldne fakturaer")} (${formatDkk(overdueSum)} DKK)`);
  else if (unpaid) parts.push(`${plural(unpaid, "ubetalt faktura", "ubetalte fakturaer")} inden for frist`);
  if (next) parts.push(`et kommende møde ${formatEventStart(next)} (${next.title})`);
  if (!parts.length) return "";
  const text = parts.join(" og ");
  return ` Der er ${text}.`;
}

function formatResults(
  query: string,
  timeframe: keyof typeof TIMEFRAMES,
  searched: SystemKey[],
  results: Results,
  status: SearchStatus,
): string {
  const total =
    (results.economic ? results.economic.summaries.length + results.economic.otherMatches.length : 0) +
    (results.dinero ? results.dinero.contacts.length + results.dinero.invoices.length : 0) +
    results.emails.length + results.events.length + results.files.length + results.contacts.length + results.slack.length;
  const names = searched.map((s) => SYSTEM_NAMES[s]);
  const next = nextMeeting(results.events);
  const lines = [
    `Fandt ${plural(total, "resultat", "resultater")} for "${query}" på tværs af ${names.join(", ")}.${highlights(results, next)}`,
    `Tidsrum: ${TIMEFRAME_NAMES[timeframe]}${searched.some((s) => s === "outlook" || s === "google") ? " (kalendere søges også fremad)" : ""}.`,
    "",
  ];

  if (results.economic && (results.economic.summaries.length || results.economic.otherMatches.length)) lines.push(...formatEconomic(results.economic));

  const section = (title: string, items: string[]) => {
    if (!items.length) return;
    lines.push(`${title} (${plural(items.length, "resultat", "resultater")})`, ...items.map((i) => `- ${i}`), "");
  };
  section("DINERO-KONTAKTER", (results.dinero?.contacts ?? []).map((c) => [c.name, c.email, c.city].filter(Boolean).join(", ")));
  section("DINERO-FAKTURAER", (results.dinero?.invoices ?? []).map(formatDineroInvoice));
  const tag = (source: string, sources: Set<string>) => (sources.size > 1 ? ` [${source}]` : "");

  const emailSources = new Set(results.emails.map((e) => e.source));
  section("EMAIL", results.emails.map((e) => `${e.date ?? "Ukendt dato"}: ${e.subject}${e.from ? ` (fra: ${e.from})` : ""}${tag(e.source, emailSources)}`));

  const eventSources = new Set(results.events.map((e) => e.source));
  section("KALENDER", sortEvents(results.events).slice(0, MAX_ITEMS).map((e) => {
    const duration = formatDuration(e);
    return `${formatEventStart(e)}: ${e.title}${duration ? ` (${duration})` : ""}${tag(e.source, eventSources)}`;
  }));
  if (next) lines.splice(lines.length - 1, 0, `Næste møde: ${formatEventStart(next)} – ${next.title}`);

  const fileSources = new Set(results.files.map((f) => f.source));
  section("FILER", results.files.map((f) =>
    `${f.name}${f.folder ? " (mappe)" : ""}${f.modified ? ` (sidst ændret: ${f.modified})` : ""}${tag(f.source, fileSources)}${f.url ? ` ${f.url}` : ""}`,
  ));

  const contactSources = new Set(results.contacts.map((c) => c.source));
  section("KONTAKTER", results.contacts.map((c) =>
    `${c.name ?? "(uden navn)"}${c.email ? ` <${c.email}>` : ""}${c.company ? `, ${c.company}` : ""}${tag(c.source, contactSources)}`,
  ));

  section("SLACK", results.slack.map((m) => `${m.channel ?? "(kanal)"} ${m.time ?? ""}: ${m.text}`));

  if (status.empty.length) lines.push(`Systemer uden resultater: ${status.empty.map((s) => SYSTEM_NAMES[s]).join(", ")}`);
  if (status.failed.length) lines.push(`Søgninger der fejlede: ${status.failed.join("; ")}`);
  if (status.notConnected.length) lines.push(`Systemer ikke tilsluttet: ${status.notConnected.map((s) => SYSTEM_NAMES[s]).join(", ")}`);
  if (status.disabled.length) lines.push(`Ikke aktiveret af organisationen: ${status.disabled.map((s) => SYSTEM_NAMES[s]).join(", ")}`);
  if (searched.length === 1 && status.notConnected.length) {
    lines.push(`Kun ${SYSTEM_NAMES[searched[0]!]} er søgt. Forbind ${orList(status.notConnected.map((s) => SYSTEM_NAMES[s]))} under Indstillinger → Forbindelser for et mere komplet billede.`);
  }
  return lines.join("\n").trimEnd();
}

// --- Indsamling (bruges af toolet og af /api/search) ---

export interface SearchStatus { empty: SystemKey[]; failed: string[]; notConnected: SystemKey[]; disabled: SystemKey[] }

// Enten en besked til brugeren (for kort søgning, intet forbundet) eller de samlede resultater.
export type CollectedSearch =
  | { kind: "message"; text: string }
  | { kind: "results"; query: string; timeframe: keyof typeof TIMEFRAMES; searched: SystemKey[]; results: Results; status: SearchStatus };

export async function collectEverywhere(ctx: ToolContext, { query, timeframe, systems }: z.output<typeof searchEverywhereSchema>): Promise<CollectedSearch> {
  if (query.length < MIN_QUERY_LENGTH) {
    return { kind: "message", text: `Søgeordet "${query}" er for kort til at give brugbare resultater. Skriv et kundenavn, en person eller et emne på mindst ${MIN_QUERY_LENGTH} tegn.` };
  }

  const user = await getUserByEmail(ctx.userId);
  const enabled = user ? enabledPersonalConnectors(user) : [];
  const status = user ? (await getConnectorStatus([user.email])).get(user.email) : undefined;
  const connected: Record<SystemKey, boolean> = {
    economic: Boolean(status?.economic.connected),
    dinero: Boolean(status?.dinero.connected),
    outlook: Boolean(status?.outlook),
    google: Boolean(status?.google.connected),
    slack: Boolean(status?.slack.connected),
  };
  const available = SYSTEMS.filter((s) => enabled.includes(s) && connected[s]);
  const disabled = SYSTEMS.filter((s) => !enabled.includes(s));
  const notConnected = SYSTEMS.filter((s) => enabled.includes(s) && !connected[s]);

  if (!available.length) {
    return { kind: "message", text: "Du har ikke forbundet nogen systemer, der kan søges i endnu. Forbind fx e-conomic, Dinero, Microsoft 365, Google Workspace eller Slack under Indstillinger → Forbindelser, så kan jeg samle information på tværs af dem." };
  }
  const searched = systems ? available.filter((s) => systems.includes(s)) : available;
  if (!searched.length) {
    return { kind: "message", text: `Ingen af de valgte systemer (${systems!.map((s) => SYSTEM_NAMES[s]).join(", ")}) er forbundet. Forbundne systemer: ${available.map((s) => SYSTEM_NAMES[s]).join(", ")}.` };
  }

  const results: Results = { emails: [], events: [], files: [], contacts: [], slack: [] };
  const searches = buildSearches(ctx, searched, query, TIMEFRAMES[timeframe], results);
  const settled = await Promise.allSettled(searches.map((s) => withTimeout(s.run(), SEARCH_TIMEOUT_MS)));

  const found = new Map<SystemKey, number>();
  // Fejl med samme årsag i samme system (fx manglende tilladelser) samles til én linje.
  const failures = new Map<string, { system: SystemKey; labels: string[]; reason: string }>();
  settled.forEach((result, i) => {
    const search = searches[i]!;
    if (result.status === "fulfilled") {
      found.set(search.system, (found.get(search.system) ?? 0) + result.value);
      return;
    }
    const reason = result.reason instanceof SearchTimeout
      ? `timeout efter ${SEARCH_TIMEOUT_MS / 1000} sek.`
      : result.reason instanceof Error ? result.reason.message : String(result.reason);
    const key = `${search.system}\n${reason}`;
    const entry = failures.get(key) ?? { system: search.system, labels: [], reason };
    entry.labels.push(search.label);
    failures.set(key, entry);
  });
  const failed = [...failures.values()].map((f) => `${SYSTEM_NAMES[f.system]} (${f.labels.join(", ")}): ${f.reason}`);
  // Uden resultater = alle systemets søgninger lykkedes eller fejlede, men ingen fandt noget.
  const empty = searched.filter((s) => !found.get(s) && searches.some((x) => x.system === s && settled[searches.indexOf(x)]!.status === "fulfilled"));

  return {
    kind: "results",
    query,
    timeframe,
    searched,
    results,
    status: { empty, failed, notConnected: systems ? [] : notConnected, disabled: systems ? [] : disabled },
  };
}

// --- Selve toolet ---

export async function searchEverywhere(ctx: ToolContext, args: z.output<typeof searchEverywhereSchema>): Promise<string> {
  const collected = await collectEverywhere(ctx, args);
  if (collected.kind === "message") return collected.text;
  return formatResults(collected.query, collected.timeframe, collected.searched, collected.results, collected.status);
}

export const crossSystemTools: ConnectorTool[] = [
  {
    name: "search_everywhere",
    description:
      "Søger på tværs af alle brugerens tilsluttede systemer efter information om en kunde, person, projekt eller emne. Samler resultater fra regnskab, email, kalender, filer og chat i ét overblik. Brug dette når brugeren spørger 'hvad ved vi om [X]', 'forbered mig til møde med [X]', 'find alt om [X]', eller lignende brede spørgsmål.",
    schema: searchEverywhereSchema,
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: (ctx, input) => searchEverywhere(ctx, searchEverywhereSchema.parse(input)),
  },
];

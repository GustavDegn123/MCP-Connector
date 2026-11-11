import { AGENT_SLUGS, type AgentSlug } from "../config/agents.js";
import { logWarning } from "../lib/log.js";
import { supabase } from "./supabase.js";

// Agenternes indstillinger pr. organisation (organizations.agent_settings, jsonb), redigeret på Agenter-siden (/agents/:slug):
// salgsagentens trin, kørselsplan og signatur, hvilke agenter der er pauset, ledergodkendelsesgrænser for tilbud og fakturaer og
// datasynkroniseringens interval. Manglende felter falder tilbage til standarden (alt slået til og aktivt, kl. 6, 12 og 18,
// firmanavnet som signatur, ingen egen grænse). Findes kolonnen ikke endnu (migrationen er ikke kørt), bruges standarden, så
// pipelinen aldrig stopper af den grund.

// leads: nye henvendelser bliver til tilbud eller opklarende svar (quote_send, reply_draft); replies: svar på kundens spørgsmål
// og forhandling (reply_to_question); followups: opfølgning på ubesvarede tilbud; reminders: betalingspåmindelser.
// Statusopdateringer (accept, afslag, tabt) er kun notifikationer og kan ikke slås fra.
export const AGENT_TASKS = ["leads", "replies", "followups", "reminders"] as const;
export type AgentTask = (typeof AGENT_TASKS)[number];

// three_daily: kl. 6 (fuld), 12 og 18; morning: kun kl. 6 (fuld); manual: kun "Kør nu".
export const AGENT_SCHEDULES = ["three_daily", "morning", "manual"] as const;
export type AgentSchedule = (typeof AGENT_SCHEDULES)[number];

// Datasynkroniseringens interval (jobs/sync-all.ts). three_daily: kl. 6, 12 og 18 (som før intervallet kunne vælges).
export const SYNC_INTERVALS = ["quarter_hour", "hourly", "six_hours", "three_daily", "daily", "manual"] as const;
export type SyncInterval = (typeof SYNC_INTERVALS)[number];

export const MAX_SIGNATURE_CHARS = 500;
export const MAX_APPROVAL_THRESHOLD = 1_000_000_000;

export interface AgentSettings {
  tasks: Record<AgentTask, boolean>;
  schedule: AgentSchedule;
  // null: "Med venlig hilsen" og firmanavnet.
  signature: string | null;
  // Pausede agenter; en agent, der ikke står her, er aktiv.
  paused: Partial<Record<AgentSlug, boolean>>;
  // Kræv ledergodkendelse over (kr. ekskl. moms); null: platformens standard (QUOTE_APPROVAL_THRESHOLD eller 250.000).
  quoteApprovalThreshold: number | null;
  invoiceApprovalThreshold: number | null;
  syncInterval: SyncInterval;
}

export const DEFAULT_AGENT_SETTINGS: AgentSettings = {
  tasks: { leads: true, replies: true, followups: true, reminders: true },
  schedule: "three_daily",
  signature: null,
  paused: {},
  quoteApprovalThreshold: null,
  invoiceApprovalThreshold: null,
  syncInterval: "three_daily",
};

// En pauset agent kan ikke køres med "Kør nu", før den er genoptaget.
export class AgentPausedError extends Error {}

export const isPaused = (settings: Pick<AgentSettings, "paused">, slug: AgentSlug) => settings.paused[slug] === true;

// De trin, salgs-pipelinen faktisk kører: trinnet skal være slået til, og agenten bag det må ikke være pauset. Salgsagenten
// står for nye henvendelser og kundesvar, Tilbudsagenten for opfølgning og Faktureringsagenten for betalingspåmindelser.
export function effectiveTasks(settings: Pick<AgentSettings, "tasks" | "paused">): Record<AgentTask, boolean> {
  const { tasks } = settings;
  return {
    leads: tasks.leads && !isPaused(settings, "sales"),
    replies: tasks.replies && !isPaused(settings, "sales"),
    followups: tasks.followups && !isPaused(settings, "quotes"),
    reminders: tasks.reminders && !isPaused(settings, "invoicing"),
  };
}

const threshold = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value > 0 && value <= MAX_APPROVAL_THRESHOLD ? Math.round(value) : null;

const UNDEFINED_COLUMN = "42703";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

// Det gemte objekt lagt oven på standarden; ukendte eller ugyldige felter ignoreres.
export function toAgentSettings(stored: unknown): AgentSettings {
  const value = isPlainObject(stored) ? stored : {};
  const tasks = isPlainObject(value.tasks) ? value.tasks : {};
  const signature = typeof value.signature === "string" && value.signature.trim() ? value.signature.trim().slice(0, MAX_SIGNATURE_CHARS) : null;
  return {
    tasks: Object.fromEntries(AGENT_TASKS.map((task) => [task, typeof tasks[task] === "boolean" ? tasks[task] : DEFAULT_AGENT_SETTINGS.tasks[task]])) as Record<AgentTask, boolean>,
    schedule: AGENT_SCHEDULES.includes(value.schedule as AgentSchedule) ? (value.schedule as AgentSchedule) : DEFAULT_AGENT_SETTINGS.schedule,
    signature,
    paused: Object.fromEntries(AGENT_SLUGS.filter((slug) => isPlainObject(value.paused) && value.paused[slug] === true).map((slug) => [slug, true])),
    quoteApprovalThreshold: threshold(value.quoteApprovalThreshold),
    invoiceApprovalThreshold: threshold(value.invoiceApprovalThreshold),
    syncInterval: SYNC_INTERVALS.includes(value.syncInterval as SyncInterval) ? (value.syncInterval as SyncInterval) : DEFAULT_AGENT_SETTINGS.syncInterval,
  };
}

export async function getAgentSettings(orgId: string): Promise<AgentSettings> {
  const { data, error } = await supabase().from("organizations").select("agent_settings").eq("id", orgId).maybeSingle();
  if (error?.code === UNDEFINED_COLUMN) {
    logWarning("organizations.agent_settings findes ikke endnu; salgsagenten bruger standardindstillingerne", error.message);
    return DEFAULT_AGENT_SETTINGS;
  }
  if (error) throw new Error(`Kunne ikke hente agentindstillinger: ${error.message}`);
  return toAgentSettings(data?.agent_settings);
}

// Gemmer de samlede indstillinger; null, hvis organisationen ikke findes.
export async function setAgentSettings(orgId: string, settings: AgentSettings): Promise<AgentSettings | null> {
  const { data, error } = await supabase().from("organizations").update({ agent_settings: settings }).eq("id", orgId).select("agent_settings").maybeSingle();
  if (error?.code === UNDEFINED_COLUMN) throw new Error("Agentindstillingerne kan ikke gemmes endnu: databasen mangler kolonnen organizations.agent_settings.");
  if (error) throw new Error(`Kunne ikke gemme agentindstillinger: ${error.message}`);
  return data ? toAgentSettings(data.agent_settings) : null;
}

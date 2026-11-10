import { logWarning } from "../lib/log.js";
import { supabase } from "./supabase.js";

// Salgsagentens indstillinger pr. organisation (organizations.agent_settings, jsonb): hvilke trin agenten kører, hvornår den
// planlagte kørsel må køre, og en egen signatur under mailene. Manglende felter falder tilbage til standarden (alt slået til,
// kl. 6, 12 og 18, firmanavnet som signatur). Findes kolonnen ikke endnu (migrationen er ikke kørt), bruges standarden, så
// pipelinen aldrig stopper af den grund.

// leads: nye henvendelser bliver til tilbud eller opklarende svar (quote_send, reply_draft); replies: svar på kundens spørgsmål
// og forhandling (reply_to_question); followups: opfølgning på ubesvarede tilbud; reminders: betalingspåmindelser.
// Statusopdateringer (accept, afslag, tabt) er kun notifikationer og kan ikke slås fra.
export const AGENT_TASKS = ["leads", "replies", "followups", "reminders"] as const;
export type AgentTask = (typeof AGENT_TASKS)[number];

// three_daily: kl. 6 (fuld), 12 og 18; morning: kun kl. 6 (fuld); manual: kun "Kør nu".
export const AGENT_SCHEDULES = ["three_daily", "morning", "manual"] as const;
export type AgentSchedule = (typeof AGENT_SCHEDULES)[number];

export const MAX_SIGNATURE_CHARS = 500;

export interface AgentSettings {
  tasks: Record<AgentTask, boolean>;
  schedule: AgentSchedule;
  // null: "Med venlig hilsen" og firmanavnet.
  signature: string | null;
}

export const DEFAULT_AGENT_SETTINGS: AgentSettings = {
  tasks: { leads: true, replies: true, followups: true, reminders: true },
  schedule: "three_daily",
  signature: null,
};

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

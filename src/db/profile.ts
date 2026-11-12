import { supabase } from "./supabase.js";

// Den personlige profil (/profile): felterne på public.users fra supabase/027_profile_and_settings.sql. Kun brugerens egen række
// læses og ændres (opslag på brugerens id fra sessionen).

export const LANGUAGES = ["da", "en"] as const;
export type Language = (typeof LANGUAGES)[number];
export const STATUS_FREQUENCIES = ["realtime", "daily", "approvals_only"] as const;
export type StatusFrequency = (typeof STATUS_FREQUENCIES)[number];

export interface Profile {
  fullName: string | null;
  email: string;
  title: string | null;
  signature: string | null;
  language: Language;
  notifications: { inApp: boolean; email: boolean; push: boolean; teams: boolean };
  agentStatusFrequency: StatusFrequency;
  // Agenter, brugeren har slået fra i chatten (slug → false); manglende er til.
  agentUpdates: Record<string, boolean>;
  awayMode: boolean;
  awayDelegateUserId: string | null;
}

export type ProfilePatch = Partial<Omit<Profile, "email" | "notifications">> & { notifications?: Partial<Profile["notifications"]> };

const COLUMNS =
  "email, display_name, title, signature, language, notification_in_app, notification_email, notification_push, notification_teams, agent_status_frequency, agent_updates, away_mode, away_delegate_user_id";

function toProfile(row: any): Profile {
  const updates = row.agent_updates && typeof row.agent_updates === "object" && !Array.isArray(row.agent_updates) ? row.agent_updates : {};
  return {
    fullName: row.display_name ?? null,
    email: row.email,
    title: row.title ?? null,
    signature: row.signature ?? null,
    language: (LANGUAGES as readonly string[]).includes(row.language) ? row.language : "da",
    notifications: {
      inApp: row.notification_in_app !== false,
      email: row.notification_email !== false,
      push: row.notification_push === true,
      teams: row.notification_teams === true,
    },
    agentStatusFrequency: (STATUS_FREQUENCIES as readonly string[]).includes(row.agent_status_frequency) ? row.agent_status_frequency : "daily",
    agentUpdates: Object.fromEntries(Object.entries(updates).filter(([, on]) => typeof on === "boolean")) as Record<string, boolean>,
    awayMode: row.away_mode === true,
    awayDelegateUserId: row.away_delegate_user_id ?? null,
  };
}

export async function getProfile(userId: string): Promise<Profile | null> {
  const { data, error } = await supabase().from("users").select(COLUMNS).eq("id", userId).maybeSingle();
  if (error) throw new Error(`Kunne ikke hente profilen: ${error.message}`);
  return data ? toProfile(data) : null;
}

// Kun de felter, der er sat; undefined betyder "uændret".
export async function updateProfile(userId: string, patch: ProfilePatch): Promise<Profile | null> {
  const row: Record<string, unknown> = {};
  if (patch.fullName !== undefined) row.display_name = patch.fullName;
  if (patch.title !== undefined) row.title = patch.title;
  if (patch.signature !== undefined) row.signature = patch.signature;
  if (patch.language !== undefined) row.language = patch.language;
  if (patch.notifications?.inApp !== undefined) row.notification_in_app = patch.notifications.inApp;
  if (patch.notifications?.email !== undefined) row.notification_email = patch.notifications.email;
  if (patch.notifications?.push !== undefined) row.notification_push = patch.notifications.push;
  if (patch.notifications?.teams !== undefined) row.notification_teams = patch.notifications.teams;
  if (patch.agentStatusFrequency !== undefined) row.agent_status_frequency = patch.agentStatusFrequency;
  if (patch.agentUpdates !== undefined) row.agent_updates = patch.agentUpdates;
  if (patch.awayMode !== undefined) row.away_mode = patch.awayMode;
  if (patch.awayDelegateUserId !== undefined) row.away_delegate_user_id = patch.awayDelegateUserId;
  if (!Object.keys(row).length) return getProfile(userId);
  const { data, error } = await supabase().from("users").update(row).eq("id", userId).select(COLUMNS);
  if (error) throw new Error(`Kunne ikke gemme profilen: ${error.message}`);
  return data?.[0] ? toProfile(data[0]) : null;
}

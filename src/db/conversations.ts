import { supabase } from "./supabase.js";

export const DEFAULT_TITLE = "Ny samtale";
const TITLE_LENGTH = 50;

// Gemt historik er kun tekst; tool-kald og -resultater gemmes ikke.
export interface StoredMessage {
  role: "user" | "assistant";
  content: string;
}

export interface ConversationSummary {
  id: string;
  title: string;
  updatedAt: string;
}

export interface Conversation extends ConversationSummary {
  messages: StoredMessage[];
}

function toSummary(row: any): ConversationSummary {
  return { id: row.id, title: row.title || DEFAULT_TITLE, updatedAt: row.updated_at };
}

// Titel fra første bruger-besked: første linje, max 50 tegn, afkortet ved et ord hvis muligt.
export function titleFromMessages(messages: StoredMessage[]): string {
  const first = messages.find((m) => m.role === "user")?.content.replace(/\s+/g, " ").trim();
  if (!first) return DEFAULT_TITLE;
  if (first.length <= TITLE_LENGTH) return first;
  const cut = first.slice(0, TITLE_LENGTH);
  const space = cut.lastIndexOf(" ");
  return `${(space > 30 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

export async function createConversation(userId: string, title?: string): Promise<string> {
  const { data, error } = await supabase()
    .from("conversations")
    .insert({ user_id: userId, title: title?.trim() || DEFAULT_TITLE })
    .select("id")
    .single();
  if (error) throw new Error(`Kunne ikke oprette samtale: ${error.message}`);
  return data.id;
}

// Gemmer hele besked-arrayet. Titlen sættes fra første bruger-besked, så længe den stadig er standardtitlen.
export async function updateConversation(
  id: string,
  userId: string,
  messages: StoredMessage[],
  title?: string,
): Promise<ConversationSummary | null> {
  const update: Record<string, unknown> = { messages };
  if (title !== undefined) {
    update.title = title.trim() || DEFAULT_TITLE;
  } else {
    const current = await supabase().from("conversations").select("title").eq("id", id).eq("user_id", userId).maybeSingle();
    if (current.error) throw new Error(`Kunne ikke hente samtale: ${current.error.message}`);
    if (!current.data) return null;
    if (!current.data.title || current.data.title === DEFAULT_TITLE) update.title = titleFromMessages(messages);
  }

  const { data, error } = await supabase()
    .from("conversations")
    .update(update)
    .eq("id", id)
    .eq("user_id", userId)
    .select("id, title, updated_at")
    .maybeSingle();
  if (error) throw new Error(`Kunne ikke gemme samtale: ${error.message}`);
  return data ? toSummary(data) : null;
}

export async function renameConversation(id: string, userId: string, title: string): Promise<ConversationSummary | null> {
  const { data, error } = await supabase()
    .from("conversations")
    .update({ title: title.trim().slice(0, 200) || DEFAULT_TITLE })
    .eq("id", id)
    .eq("user_id", userId)
    .select("id, title, updated_at")
    .maybeSingle();
  if (error) throw new Error(`Kunne ikke omdøbe samtale: ${error.message}`);
  return data ? toSummary(data) : null;
}

export async function getConversation(id: string, userId: string): Promise<Conversation | null> {
  const { data, error } = await supabase()
    .from("conversations")
    .select("id, title, messages, updated_at")
    .eq("id", id)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error(`Kunne ikke hente samtale: ${error.message}`);
  if (!data) return null;
  const messages = (Array.isArray(data.messages) ? data.messages : []).filter(
    (m: any): m is StoredMessage => (m?.role === "user" || m?.role === "assistant") && typeof m.content === "string" && m.content !== "",
  );
  return { ...toSummary(data), messages };
}

export async function listConversations(userId: string, limit = 30): Promise<ConversationSummary[]> {
  const { data, error } = await supabase()
    .from("conversations")
    .select("id, title, updated_at")
    .eq("user_id", userId)
    .order("updated_at", { ascending: false })
    .limit(limit);
  if (error) throw new Error(`Kunne ikke liste samtaler: ${error.message}`);
  return (data ?? []).map(toSummary);
}

export async function deleteConversation(id: string, userId: string): Promise<boolean> {
  const { data, error } = await supabase().from("conversations").delete().eq("id", id).eq("user_id", userId).select("id");
  if (error) throw new Error(`Kunne ikke slette samtale: ${error.message}`);
  return (data ?? []).length > 0;
}

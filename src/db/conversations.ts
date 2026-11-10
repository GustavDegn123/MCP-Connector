import { supabase } from "./supabase.js";
import type { QuickAction } from "../tools/quick-actions.js";

export const DEFAULT_TITLE = "Ny samtale";
const TITLE_LENGTH = 25;

// Gemt historik er kun tekst; tool-kald og -resultater gemmes ikke. Assistent-svar kan have kilder
// (tool-gruppernes nøgler) og hurtighandlinger, så de vises igen, når samtalen åbnes.
export interface StoredMessage {
  role: "user" | "assistant";
  content: string;
  sources?: string[];
  actions?: QuickAction[];
  artifacts?: StoredArtifactRef[];
}

// Henvisning til et artefakt fra et svar; selve indholdet ligger i artifacts-tabellen.
export interface StoredArtifactRef {
  id: string;
  title: string;
  type: string;
  version: number;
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

// Midlertidig titel fra første bruger-besked (max 25 tegn + "..."), indtil AI-titlen er genereret.
export function titleFromMessages(messages: StoredMessage[]): string {
  const first = messages.find((m) => m.role === "user")?.content.replace(/\s+/g, " ").trim();
  if (!first) return DEFAULT_TITLE;
  if (first.length <= TITLE_LENGTH) return first;
  return `${first.slice(0, TITLE_LENGTH).trimEnd()}...`;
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

// e-conomic-overblikket gemmes for sig, så en manglende kolonne (migration 007) aldrig kan vælte selve samtalen.
export async function getConversationEconomicOverview(id: string, userId: string): Promise<string | null> {
  const { data, error } = await supabase()
    .from("conversations")
    .select("economic_overview")
    .eq("id", id)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error(`Kunne ikke hente e-conomic-overblik: ${error.message}`);
  return data?.economic_overview ?? null;
}

export async function setConversationEconomicOverview(id: string, userId: string, overview: string): Promise<void> {
  const { error } = await supabase().from("conversations").update({ economic_overview: overview }).eq("id", id).eq("user_id", userId);
  if (error) throw new Error(`Kunne ikke gemme e-conomic-overblik: ${error.message}`);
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

export interface ConversationSearchResult extends ConversationSummary {
  snippet: string;
}

const SEARCH_SCAN_LIMIT = 300;
const SNIPPET_LENGTH = 80;

// Søgeord: små bogstaver, uden dubletter; alle ord skal forekomme i samtalen (titel eller beskeder).
function searchTerms(query: string): string[] {
  return [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))].slice(0, 8);
}

// Uddrag på max 80 tegn omkring første forekomst, så det matchende ord er synligt.
function snippetAround(text: string, term: string): string {
  // Markdown-tegn fjernes, så uddraget læses som ren tekst.
  const flat = text.replace(/[*`#>|]+/g, "").replace(/\s+/g, " ").trim();
  const index = flat.toLowerCase().indexOf(term);
  if (index < 0) return flat.slice(0, SNIPPET_LENGTH);
  const start = Math.max(0, Math.min(index - 20, flat.length - SNIPPET_LENGTH));
  const snippet = flat.slice(start, start + SNIPPET_LENGTH).trim();
  return `${start > 0 ? "…" : ""}${snippet}${start + SNIPPET_LENGTH < flat.length ? "…" : ""}`;
}

// messages er JSONB, som PostgREST ikke kan filtrere på som tekst; derfor søges der her i brugerens
// seneste samtaler. Nyeste først. Snippet tages fra første besked der matcher, ellers fra titlen.
export async function searchConversations(userId: string, query: string, limit = 20): Promise<ConversationSearchResult[]> {
  const terms = searchTerms(query);
  if (!terms.length) return [];

  const { data, error } = await supabase()
    .from("conversations")
    .select("id, title, messages, updated_at")
    .eq("user_id", userId)
    .order("updated_at", { ascending: false })
    .limit(SEARCH_SCAN_LIMIT);
  if (error) throw new Error(`Kunne ikke søge i samtaler: ${error.message}`);

  const results: ConversationSearchResult[] = [];
  for (const row of data ?? []) {
    const summary = toSummary(row);
    const texts = (Array.isArray(row.messages) ? row.messages : [])
      .map((m: any) => (typeof m?.content === "string" ? m.content : ""))
      .filter(Boolean) as string[];
    const haystack = `${summary.title}\n${texts.join("\n")}`.toLowerCase();
    if (!terms.every((term) => haystack.includes(term))) continue;

    const match = texts.find((text) => text.toLowerCase().includes(terms[0]));
    results.push({ ...summary, snippet: match ? snippetAround(match, terms[0]) : snippetAround(texts[0] ?? "", terms[0]) });
    if (results.length >= limit) break;
  }
  return results;
}

const PREVIEW_LENGTH = 90;

// Sidste beskeds tekst på én linje uden markdown-tegn, til sidebaren.
export function messagePreview(messages: unknown): string | null {
  if (!Array.isArray(messages)) return null;
  const last = [...messages].reverse().find((m): m is StoredMessage => typeof m?.content === "string" && m.content.trim() !== "");
  if (!last) return null;
  const text = last.content.replace(/[*_`#>|]+/g, "").replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\s+/g, " ").trim();
  return text.length > PREVIEW_LENGTH ? `${text.slice(0, PREVIEW_LENGTH).trimEnd()}…` : text;
}

// Med et uddrag af sidste besked; selve beskederne sendes ikke med (gemt historik er kun tekst, så det er billigt).
export async function listConversations(userId: string, limit = 30): Promise<(ConversationSummary & { preview: string | null })[]> {
  const { data, error } = await supabase()
    .from("conversations")
    .select("id, title, updated_at, messages")
    .eq("user_id", userId)
    .order("updated_at", { ascending: false })
    .limit(limit);
  if (error) throw new Error(`Kunne ikke liste samtaler: ${error.message}`);
  return (data ?? []).map((row) => ({ ...toSummary(row), preview: messagePreview(row.messages) }));
}

export async function deleteConversation(id: string, userId: string): Promise<boolean> {
  const { data, error } = await supabase().from("conversations").delete().eq("id", id).eq("user_id", userId).select("id");
  if (error) throw new Error(`Kunne ikke slette samtale: ${error.message}`);
  return (data ?? []).length > 0;
}

// Antal samtaler på platformen (til platform-statistik).
export async function countConversations(): Promise<number> {
  const { count, error } = await supabase().from("conversations").select("id", { count: "exact", head: true });
  if (error) throw new Error(`Kunne ikke tælle samtaler: ${error.message}`);
  return count ?? 0;
}

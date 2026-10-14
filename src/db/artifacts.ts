import { supabase } from "./supabase.js";

// Artefakter (artifacts-tabellen): struktureret output fra chatten, fx præsentationer, vist i artefakt-panelet.
// Hver ny version er en ny række med parent_id til den forrige og version + 1. user_id er users.id (ikke email).
// Serveren bruger service-nøglen, så ejerskab tjekkes her: alle opslag filtrerer på user_id.

export type ArtifactType = "presentation" | "html" | "table" | "code";

export interface Artifact {
  id: string;
  conversationId: string | null;
  title: string;
  type: ArtifactType;
  content: unknown;
  version: number;
  parentId: string | null;
  createdAt: string;
}

// Til listen i UI'et: rootId samler versionerne af samme artefakt.
export interface ArtifactSummary extends Omit<Artifact, "content"> {
  rootId: string;
}

const COLUMNS = "id, conversation_id, title, type, content, version, parent_id, created_at";
const SUMMARY_COLUMNS = "id, conversation_id, title, type, version, parent_id, created_at";

function toArtifact(row: any): Artifact {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    title: row.title,
    type: row.type,
    content: row.content,
    version: row.version ?? 1,
    parentId: row.parent_id,
    createdAt: row.created_at,
  };
}

export interface NewArtifact {
  conversationId: string | null;
  userId: string;
  orgId: string | null;
  title: string;
  type: ArtifactType;
  content: unknown;
  // Den version, den nye række afløser; så bliver den version + 1.
  parent?: Pick<Artifact, "id" | "version"> | null;
}

export async function createArtifact(artifact: NewArtifact): Promise<Artifact> {
  const { data, error } = await supabase()
    .from("artifacts")
    .insert({
      conversation_id: artifact.conversationId,
      user_id: artifact.userId,
      org_id: artifact.orgId,
      title: artifact.title,
      type: artifact.type,
      content: artifact.content,
      version: artifact.parent ? artifact.parent.version + 1 : 1,
      parent_id: artifact.parent?.id ?? null,
    })
    .select(COLUMNS)
    .single();
  if (error) throw new Error(`Kunne ikke gemme artefakt: ${error.message}`);
  return toArtifact(data);
}

export async function getArtifact(id: string, userId: string): Promise<Artifact | null> {
  const { data, error } = await supabase().from("artifacts").select(COLUMNS).eq("id", id).eq("user_id", userId).maybeSingle();
  if (error) throw new Error(`Kunne ikke hente artefakt: ${error.message}`);
  return data ? toArtifact(data) : null;
}

// Alle artefakter (alle versioner) i en samtale, ældste først, med rootId til at gruppere versioner.
export async function listArtifacts(conversationId: string, userId: string): Promise<ArtifactSummary[]> {
  const { data, error } = await supabase()
    .from("artifacts")
    .select(SUMMARY_COLUMNS)
    .eq("conversation_id", conversationId)
    .eq("user_id", userId)
    .order("created_at");
  if (error) throw new Error(`Kunne ikke hente artefakter: ${error.message}`);
  const rows: Omit<Artifact, "content">[] = (data ?? []).map((row) => {
    const { content: _content, ...rest } = toArtifact({ ...row, content: null });
    return rest;
  });
  const byId = new Map(rows.map((row) => [row.id, row]));
  const rootOf = (row: Omit<Artifact, "content">): string => {
    let current = row;
    for (let guard = 0; current.parentId && byId.has(current.parentId) && guard < 100; guard++) current = byId.get(current.parentId)!;
    return current.id;
  };
  return rows.map((row) => ({ ...row, rootId: rootOf(row) }));
}

// Seneste version (med indhold) af hvert artefakt i samtalen; bruges som kontekst, så AI'en kan lave en ny version.
export async function latestArtifacts(conversationId: string, userId: string): Promise<Artifact[]> {
  const { data, error } = await supabase()
    .from("artifacts")
    .select(COLUMNS)
    .eq("conversation_id", conversationId)
    .eq("user_id", userId)
    .order("created_at");
  if (error) throw new Error(`Kunne ikke hente artefakter: ${error.message}`);
  const rows = (data ?? []).map(toArtifact);
  const superseded = new Set(rows.map((row) => row.parentId).filter(Boolean));
  return rows.filter((row) => !superseded.has(row.id));
}

// Seneste version (med indhold) af brugerens artefakter af én type på tværs af samtaler, nyeste først.
export async function latestArtifactsOfType(userId: string, type: ArtifactType, limit = 50): Promise<Artifact[]> {
  const { data, error } = await supabase()
    .from("artifacts")
    .select(COLUMNS)
    .eq("user_id", userId)
    .eq("type", type)
    .order("created_at", { ascending: false })
    .limit(500);
  if (error) throw new Error(`Kunne ikke hente artefakter: ${error.message}`);
  const rows = (data ?? []).map(toArtifact);
  const superseded = new Set(rows.map((row) => row.parentId).filter(Boolean));
  return rows.filter((row) => !superseded.has(row.id)).slice(0, limit);
}

// En ny samtale får først sit id, når svaret gemmes; artefakter oprettet undervejs knyttes til den bagefter.
export async function attachArtifacts(ids: string[], conversationId: string, userId: string): Promise<void> {
  if (!ids.length) return;
  const { error } = await supabase().from("artifacts").update({ conversation_id: conversationId }).in("id", ids).eq("user_id", userId).is("conversation_id", null);
  if (error) throw new Error(`Kunne ikke knytte artefakter til samtalen: ${error.message}`);
}

// Fremmednøglerne har ingen ON DELETE CASCADE: artefakterne slettes før samtalen eller brugeren.
// Alle versioner slettes i ét kald, så parent_id-referencerne mellem dem ikke blokerer.
export async function deleteConversationArtifacts(conversationId: string, userId: string): Promise<void> {
  const { error } = await supabase().from("artifacts").delete().eq("conversation_id", conversationId).eq("user_id", userId);
  if (error) throw new Error(`Kunne ikke slette samtalens artefakter: ${error.message}`);
}

export async function deleteUserArtifacts(userId: string): Promise<void> {
  const { error } = await supabase().from("artifacts").delete().eq("user_id", userId);
  if (error) throw new Error(`Kunne ikke slette brugerens artefakter: ${error.message}`);
}

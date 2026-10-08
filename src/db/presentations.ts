import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import { supabase } from "./supabase.js";

// Tabel og den private bucket "presentations" oprettes af supabase/009_presentations.sql.
// Filerne ligger som {orgId}/{userId}/{fileName}; brugere uden organisation under "personal".
const BUCKET = "presentations";

export const PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

export interface PresentationOwner {
  id: string;
  email: string;
  orgId: string | null;
}

export interface SavePresentation {
  fileName: string;
  title: string;
  slideCount: number;
  buffer: Buffer;
}

export async function savePresentation(owner: PresentationOwner, file: SavePresentation): Promise<void> {
  const storagePath = `${owner.orgId ?? "personal"}/${owner.id}/${file.fileName}`;
  const uploaded = await supabase().storage.from(BUCKET).upload(storagePath, file.buffer, { contentType: PPTX_MIME });
  if (uploaded.error) throw new Error(`Kunne ikke uploade præsentationen: ${uploaded.error.message}`);

  const { error } = await supabase().from("presentations").insert({
    file_name: file.fileName,
    user_id: owner.id,
    user_email: owner.email,
    org_id: owner.orgId,
    storage_path: storagePath,
    title: file.title,
    slide_count: file.slideCount,
    size_bytes: file.buffer.length,
  });
  if (error) {
    // Ingen række = ingen download; filen ville ellers ligge forældreløs i bucketen.
    await supabase().storage.from(BUCKET).remove([storagePath]);
    throw new Error(`Kunne ikke gemme præsentationen: ${error.message}`);
  }
}

// Kun ejerens egne filer findes; en andens filnavn giver null ligesom et ukendt.
export async function openPresentation(userId: string, fileName: string): Promise<{ stream: Readable; size: number } | null> {
  const { data, error } = await supabase()
    .from("presentations")
    .select("storage_path")
    .eq("file_name", fileName)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error(`Kunne ikke hente præsentationen: ${error.message}`);
  if (!data) return null;

  const downloaded = await supabase().storage.from(BUCKET).download(data.storage_path);
  if (downloaded.error) {
    if ((downloaded.error as { status?: number }).status === 404 || /not found/i.test(downloaded.error.message)) return null;
    throw new Error(`Kunne ikke hente præsentationen: ${downloaded.error.message}`);
  }
  const blob = downloaded.data;
  return { stream: Readable.fromWeb(blob.stream() as ReadableStream), size: blob.size };
}

// Sletter brugerens præsentationer ældre end cutoff (fil og række).
export async function deletePresentationsBefore(userId: string, cutoff: Date): Promise<void> {
  const { data, error } = await supabase()
    .from("presentations")
    .select("file_name, storage_path")
    .eq("user_id", userId)
    .lt("created_at", cutoff.toISOString());
  if (error) throw new Error(`Kunne ikke hente gamle præsentationer: ${error.message}`);
  if (!data?.length) return;

  const removed = await supabase().storage.from(BUCKET).remove(data.map((row) => row.storage_path));
  if (removed.error) throw new Error(`Kunne ikke slette gamle præsentationer: ${removed.error.message}`);
  const deleted = await supabase().from("presentations").delete().in("file_name", data.map((row) => row.file_name));
  if (deleted.error) throw new Error(`Kunne ikke slette gamle præsentationer: ${deleted.error.message}`);
}

import { randomUUID } from "node:crypto";
import { extname } from "node:path";
import { getProject } from "./projects.js";
import { constructionDb, supabase } from "./supabase.js";

// Dokumenter (construction.documents, migration 023) og filerne i den private storage-bucket "documents".
// Serveren bruger service-nøglen, så alle opslag filtrerer på org_id, og et projekt, der kobles på, skal tilhøre organisationen.
// Filerne udleveres kun som kortlivede signerede links; bucketten er aldrig offentlig.

export const DOCUMENTS_BUCKET = "documents";
export const MAX_DOCUMENT_BYTES = 25 * 1024 * 1024;

export type DocumentKind = "image" | "pdf" | "word" | "excel";

// Tilladte filendelser med MIME-type og kategori. MIME-typen gemmes ud fra endelsen, ikke ud fra browserens påstand.
const FILE_TYPES: Record<string, { mime: string; kind: DocumentKind }> = {
  ".jpg": { mime: "image/jpeg", kind: "image" },
  ".jpeg": { mime: "image/jpeg", kind: "image" },
  ".png": { mime: "image/png", kind: "image" },
  ".heic": { mime: "image/heic", kind: "image" },
  ".heif": { mime: "image/heif", kind: "image" },
  ".pdf": { mime: "application/pdf", kind: "pdf" },
  ".doc": { mime: "application/msword", kind: "word" },
  ".docx": { mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", kind: "word" },
  ".xls": { mime: "application/vnd.ms-excel", kind: "excel" },
  ".xlsx": { mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", kind: "excel" },
};
export const DOCUMENT_EXTENSIONS = Object.keys(FILE_TYPES);
export const DOCUMENT_KINDS: readonly DocumentKind[] = ["image", "pdf", "word", "excel"];
const MIME_KINDS = new Map(Object.values(FILE_TYPES).map((t) => [t.mime, t.kind]));
// Billeder, browsere kan vise direkte; HEIC vises kun som ikon og downloades.
const PREVIEWABLE = new Set(["image/jpeg", "image/png"]);

export function fileTypeFor(fileName: string): { mime: string; kind: DocumentKind } | null {
  return FILE_TYPES[extname(fileName).toLowerCase()] ?? null;
}

// Filens første bytes skal passe til endelsen, så fx en HTML-fil ikke kan gemmes som .png.
// docx/xlsx er zip-filer, doc/xls OLE-filer og HEIC en ISO-mediefil med "ftyp" fra byte 4.
const startsWith = (buffer: Buffer, bytes: number[], offset = 0) => bytes.every((b, i) => buffer[offset + i] === b);
export function matchesSignature(buffer: Buffer, mime: string): boolean {
  switch (mime) {
    case "image/jpeg": return startsWith(buffer, [0xff, 0xd8, 0xff]);
    case "image/png": return startsWith(buffer, [0x89, 0x50, 0x4e, 0x47]);
    case "image/heic":
    case "image/heif": return startsWith(buffer, [0x66, 0x74, 0x79, 0x70], 4);
    case "application/pdf": return startsWith(buffer, [0x25, 0x50, 0x44, 0x46]);
    case "application/msword":
    case "application/vnd.ms-excel": return startsWith(buffer, [0xd0, 0xcf, 0x11, 0xe0]);
    default: return startsWith(buffer, [0x50, 0x4b, 0x03, 0x04]);
  }
}

export interface DocumentRecord {
  id: string;
  orgId: string;
  projectId: string | null;
  uploadedBy: string | null;
  fileName: string;
  fileType: string;
  kind: DocumentKind;
  previewable: boolean;
  fileSize: number;
  storagePath: string;
  createdAt: string;
}

export interface DocumentFilter {
  kind?: DocumentKind;
  projectId?: string;
}

const COLUMNS = "id, org_id, project_id, uploaded_by, file_name, file_type, file_size, storage_path, created_at";
const PAGE = 1000;

function toDocument(row: any): DocumentRecord {
  return {
    id: row.id,
    orgId: row.org_id,
    projectId: row.project_id,
    uploadedBy: row.uploaded_by,
    fileName: row.file_name,
    fileType: row.file_type,
    kind: MIME_KINDS.get(row.file_type) ?? "pdf",
    previewable: PREVIEWABLE.has(row.file_type),
    fileSize: Number(row.file_size),
    storagePath: row.storage_path,
    createdAt: row.created_at,
  };
}

// --- Storage ---

let bucketReady: Promise<void> | null = null;

// Bucketten oprettes privat ved første upload, hvis migrationen ikke allerede har gjort det. Fejler det, prøves igen næste gang.
function ensureBucket(): Promise<void> {
  bucketReady ??= (async () => {
    const { data } = await supabase().storage.getBucket(DOCUMENTS_BUCKET);
    if (data) return;
    const { error } = await supabase().storage.createBucket(DOCUMENTS_BUCKET, {
      public: false,
      fileSizeLimit: MAX_DOCUMENT_BYTES,
      allowedMimeTypes: [...new Set(Object.values(FILE_TYPES).map((t) => t.mime))],
    });
    if (error && !/already exists/i.test(error.message)) throw new Error(`Kunne ikke oprette storage-bucketten: ${error.message}`);
  })().catch((err) => {
    bucketReady = null;
    throw err;
  });
  return bucketReady;
}

// Signerede links (sekunder). Billeder til grid og lightbox; downloads med filnavnet som Content-Disposition.
const SIGNED_URL_SECONDS = 60 * 60;
const DOWNLOAD_URL_SECONDS = 60;

export async function signedPreviewUrls(paths: string[]): Promise<Map<string, string>> {
  if (!paths.length) return new Map();
  const { data, error } = await supabase().storage.from(DOCUMENTS_BUCKET).createSignedUrls(paths, SIGNED_URL_SECONDS);
  if (error) throw new Error(`Kunne ikke hente forhåndsvisninger: ${error.message}`);
  const urls = new Map<string, string>();
  for (const d of data ?? []) if (d.path && d.signedUrl) urls.set(d.path, d.signedUrl);
  return urls;
}

export async function signedDownloadUrl(doc: DocumentRecord, inline: boolean): Promise<string> {
  const { data, error } = await supabase()
    .storage.from(DOCUMENTS_BUCKET)
    .createSignedUrl(doc.storagePath, inline ? SIGNED_URL_SECONDS : DOWNLOAD_URL_SECONDS, inline ? undefined : { download: doc.fileName });
  if (error || !data) throw new Error(`Kunne ikke hente filen: ${error?.message ?? "ukendt fejl"}`);
  return data.signedUrl;
}

// --- Metadata ---

async function assertProjectInOrg(orgId: string, projectId: string | null | undefined): Promise<void> {
  if (!projectId) return;
  if (!(await getProject(orgId, projectId))) throw new DocumentInputError("Projektet findes ikke i organisationen.");
}

// Fejl, brugeren kan rette (ukendt projekt, forkert filtype); routen svarer 400 med beskeden.
export class DocumentInputError extends Error {}

// Nyeste først.
export async function listDocuments(orgId: string, filter: DocumentFilter = {}): Promise<DocumentRecord[]> {
  const docs: DocumentRecord[] = [];
  const mimes = filter.kind ? Object.values(FILE_TYPES).filter((t) => t.kind === filter.kind).map((t) => t.mime) : null;
  for (let from = 0; ; from += PAGE) {
    let query = constructionDb().from("documents").select(COLUMNS).eq("org_id", orgId);
    if (filter.projectId) query = query.eq("project_id", filter.projectId);
    if (mimes) query = query.in("file_type", [...new Set(mimes)]);
    const { data, error } = await query.order("created_at", { ascending: false }).order("id").range(from, from + PAGE - 1);
    if (error) throw new Error(`Kunne ikke hente dokumenter: ${error.message}`);
    docs.push(...(data ?? []).map(toDocument));
    if ((data ?? []).length < PAGE) return docs;
  }
}

export async function getDocument(orgId: string, id: string): Promise<DocumentRecord | null> {
  const { data, error } = await constructionDb().from("documents").select(COLUMNS).eq("org_id", orgId).eq("id", id).maybeSingle();
  if (error) throw new Error(`Kunne ikke hente dokumentet: ${error.message}`);
  return data ? toDocument(data) : null;
}

export interface NewDocument {
  fileName: string;
  buffer: Buffer;
  uploadedBy: string;
  projectId?: string | null;
}

// Filen lægges i storage under <org>/<id>/<filnavn>, derefter gemmes metadata. Fejler det sidste, slettes filen igen.
export async function createDocument(orgId: string, input: NewDocument): Promise<DocumentRecord> {
  const type = fileTypeFor(input.fileName);
  if (!type) throw new DocumentInputError(`Filtypen understøttes ikke. Tilladt: ${DOCUMENT_EXTENSIONS.join(", ")}`);
  if (!matchesSignature(input.buffer, type.mime)) throw new DocumentInputError("Filens indhold passer ikke til filtypen.");
  await assertProjectInOrg(orgId, input.projectId);
  await ensureBucket();

  const id = randomUUID();
  const safeName = input.fileName.replace(/[^\p{L}\p{N}._ -]/gu, "_").replace(/^\.+/, "_").slice(0, 120) || "fil";
  const storagePath = `${orgId}/${id}/${safeName}`;
  const { error: uploadError } = await supabase()
    .storage.from(DOCUMENTS_BUCKET)
    .upload(storagePath, input.buffer, { contentType: type.mime, upsert: false });
  if (uploadError) throw new Error(`Kunne ikke gemme filen: ${uploadError.message}`);

  const { data, error } = await constructionDb()
    .from("documents")
    .insert({
      id,
      org_id: orgId,
      project_id: input.projectId ?? null,
      uploaded_by: input.uploadedBy,
      file_name: input.fileName.slice(0, 255),
      file_type: type.mime,
      file_size: input.buffer.length,
      storage_path: storagePath,
    })
    .select(COLUMNS)
    .single();
  if (error) {
    await supabase().storage.from(DOCUMENTS_BUCKET).remove([storagePath]);
    throw new Error(`Kunne ikke gemme dokumentet: ${error.message}`);
  }
  return toDocument(data);
}

// null fjerner koblingen. Giver null, hvis dokumentet ikke findes i organisationen.
export async function setDocumentProject(orgId: string, id: string, projectId: string | null): Promise<DocumentRecord | null> {
  await assertProjectInOrg(orgId, projectId);
  const { data, error } = await constructionDb()
    .from("documents")
    .update({ project_id: projectId })
    .eq("org_id", orgId)
    .eq("id", id)
    .select(COLUMNS)
    .maybeSingle();
  if (error) throw new Error(`Kunne ikke opdatere dokumentet: ${error.message}`);
  return data ? toDocument(data) : null;
}

// Sletter metadata og filen; false, hvis dokumentet ikke findes i organisationen.
export async function deleteDocument(orgId: string, id: string): Promise<boolean> {
  const doc = await getDocument(orgId, id);
  if (!doc) return false;
  const { error } = await constructionDb().from("documents").delete().eq("org_id", orgId).eq("id", id);
  if (error) throw new Error(`Kunne ikke slette dokumentet: ${error.message}`);
  const { error: storageError } = await supabase().storage.from(DOCUMENTS_BUCKET).remove([doc.storagePath]);
  if (storageError) console.warn(`Dokumentets fil kunne ikke slettes (${doc.storagePath}):`, storageError.message);
  return true;
}

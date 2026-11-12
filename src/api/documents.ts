import { Router } from "express";
import multer from "multer";
import * as z from "zod/v4";
import { requireOrg } from "../auth/session.js";
import {
  createDocument,
  deleteDocument,
  DOCUMENT_EXTENSIONS,
  DOCUMENT_KINDS,
  DocumentInputError,
  type DocumentKind,
  type DocumentRecord,
  fileTypeFor,
  getDocument,
  listDocuments,
  MAX_DOCUMENT_BYTES,
  setDocumentProject,
  signedDownloadUrl,
  signedPreviewUrls,
} from "../db/documents.js";
import { getProjects } from "../db/projects.js";
import type { User } from "../db/users.js";
import { originalName, runUpload } from "../lib/upload.js";
import { folderFor } from "../lib/document-folders.js";

// Dokumenter til Dokumenter-modulet og projektdetaljen. Kun den indloggede brugers egen organisation; org_id kommer
// altid fra sessionen. Filerne udleveres som kortlivede signerede links fra den private bucket.
export const documentsRouter = Router();

const requireDocumentsOrg = requireOrg("Dokumenter");

class UploadRejectedError extends Error {}

// Filen holdes i hukommelsen (max 25 MB) og sendes direkte videre til storage.
const uploadMiddleware = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_DOCUMENT_BYTES, files: 1, fields: 5 },
  fileFilter: (_req, file, cb) => {
    if (fileTypeFor(originalName(file))) cb(null, true);
    else cb(new UploadRejectedError(`Filtypen understøttes ikke. Tilladt: ${DOCUMENT_EXTENSIONS.join(", ")}`));
  },
}).single("file");

const projectIdSchema = z.uuid().nullable();
const listQuerySchema = z.object({
  kind: z.enum(DOCUMENT_KINDS as [DocumentKind, ...DocumentKind[]]).optional(),
  projectId: z.uuid().optional(),
});

// Felterne, browseren får: projektets titel til kortet og et signeret link til billedforhåndsvisning.
function toJson(doc: DocumentRecord, projectTitles: Map<string, string>, previews: Map<string, string>) {
  return {
    id: doc.id,
    fileName: doc.fileName,
    fileType: doc.fileType,
    kind: doc.kind,
    // Projektmappen (00–13) på projektets Dokumenter-fane.
    folder: folderFor(doc.fileName, doc.kind),
    fileSize: doc.fileSize,
    createdAt: doc.createdAt,
    project: doc.projectId ? { id: doc.projectId, title: projectTitles.get(doc.projectId) ?? "" } : null,
    previewUrl: doc.previewable ? (previews.get(doc.storagePath) ?? null) : null,
  };
}

async function withExtras(orgId: string, docs: DocumentRecord[]) {
  const [projects, previews] = await Promise.all([
    docs.some((d) => d.projectId) ? getProjects(orgId) : Promise.resolve([]),
    signedPreviewUrls(docs.filter((d) => d.previewable).map((d) => d.storagePath)),
  ]);
  const titles = new Map(projects.map((p) => [p.id, p.title]));
  return docs.map((doc) => toJson(doc, titles, previews));
}

documentsRouter.get("/api/documents", requireDocumentsOrg, async (req, res, next) => {
  const parsed = listQuerySchema.safeParse(req.query);
  if (!parsed.success) return void res.status(400).json({ error: z.prettifyError(parsed.error) });
  try {
    const orgId = res.locals.orgId as string;
    const docs = await listDocuments(orgId, parsed.data);
    res.set("Cache-Control", "private, no-store");
    res.json({ documents: await withExtras(orgId, docs) });
  } catch (err) {
    next(err);
  }
});

documentsRouter.post("/api/documents", requireDocumentsOrg, async (req, res, next) => {
  try {
    await runUpload(uploadMiddleware, req, res);
  } catch (err) {
    const message =
      err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE" ? "Filen er for stor (max 25 MB)."
      : err instanceof multer.MulterError ? "Upload én fil ad gangen i feltet \"file\"."
      : err instanceof UploadRejectedError ? err.message
      : "Upload fejlede.";
    if (!(err instanceof multer.MulterError || err instanceof UploadRejectedError)) console.error("Dokument-upload fejlede:", err);
    return void res.status(400).json({ error: message });
  }
  if (!req.file) return void res.status(400).json({ error: "Ingen fil modtaget." });

  const projectId = projectIdSchema.safeParse(req.body?.projectId || null);
  if (!projectId.success) return void res.status(400).json({ error: "Ugyldigt projekt." });
  try {
    const orgId = res.locals.orgId as string;
    const doc = await createDocument(orgId, {
      fileName: originalName(req.file),
      buffer: req.file.buffer,
      uploadedBy: (res.locals.user as User).id,
      projectId: projectId.data,
    });
    res.status(201).json({ document: (await withExtras(orgId, [doc]))[0] });
  } catch (err) {
    if (err instanceof DocumentInputError) return void res.status(400).json({ error: err.message });
    next(err);
  }
});

// Kobler dokumentet til et projekt (eller fjerner koblingen med null).
documentsRouter.patch("/api/documents/:id", requireDocumentsOrg, async (req, res, next) => {
  const id = z.uuid().safeParse(req.params.id);
  const projectId = projectIdSchema.safeParse(req.body?.projectId ?? null);
  if (!id.success) return void res.status(404).json({ error: "Dokumentet findes ikke." });
  if (!projectId.success) return void res.status(400).json({ error: "Ugyldigt projekt." });
  try {
    const orgId = res.locals.orgId as string;
    const doc = await setDocumentProject(orgId, id.data, projectId.data);
    if (!doc) return void res.status(404).json({ error: "Dokumentet findes ikke." });
    res.json({ document: (await withExtras(orgId, [doc]))[0] });
  } catch (err) {
    if (err instanceof DocumentInputError) return void res.status(400).json({ error: err.message });
    next(err);
  }
});

// Viderestiller til et kortlivet signeret link: ?inline=1 til visning (billeder), ellers som download med filnavnet.
documentsRouter.get("/api/documents/:id/file", requireDocumentsOrg, async (req, res, next) => {
  const id = z.uuid().safeParse(req.params.id);
  if (!id.success) return void res.status(404).json({ error: "Dokumentet findes ikke." });
  try {
    const doc = await getDocument(res.locals.orgId as string, id.data);
    if (!doc) return void res.status(404).json({ error: "Dokumentet findes ikke." });
    res.set("Cache-Control", "private, no-store");
    res.redirect(302, await signedDownloadUrl(doc, req.query.inline === "1" && doc.previewable));
  } catch (err) {
    next(err);
  }
});

documentsRouter.delete("/api/documents/:id", requireDocumentsOrg, async (req, res, next) => {
  const id = z.uuid().safeParse(req.params.id);
  if (!id.success) return void res.status(404).json({ error: "Dokumentet findes ikke." });
  try {
    if (!(await deleteDocument(res.locals.orgId as string, id.data))) return void res.status(404).json({ error: "Dokumentet findes ikke." });
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

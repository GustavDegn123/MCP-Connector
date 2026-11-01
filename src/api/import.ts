import { basename, extname } from "node:path";
import { Router, type Request, type Response } from "express";
import multer from "multer";
import * as z from "zod/v4";
import { requireSession } from "../auth/session.js";
import { buildImportPreview, IMPORT_EXTENSIONS, IMPORT_FIELDS, MAX_IMPORT_ROWS, readImportSheet, type MappingOverrides } from "../connectors/construction/import.js";
import { logAudit } from "../db/audit.js";
import { importContext, importProjects } from "../db/project-import.js";
import type { User } from "../db/users.js";

// Import af historiske sager fra Excel/CSV til organisationens construction-tabeller.
// POST /api/import/projects returnerer et preview (intet gemmes); POST /api/import/projects/confirm gemmer de sager, previewet gav.
// org_id kommer altid fra den indloggede bruger, aldrig fra requesten.

export const importRouter = Router();

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

class ImportUploadError extends Error {}

// Multer læser filnavne som latin1; browsere sender UTF-8 (samme som /api/upload i chat.ts).
function originalName(file: Express.Multer.File): string {
  const name = Buffer.from(file.originalname, "latin1").toString("utf8");
  return basename(name.includes("�") ? file.originalname : name);
}

const uploadMiddleware = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (IMPORT_EXTENSIONS.includes(extname(originalName(file)).toLowerCase())) cb(null, true);
    else cb(new ImportUploadError(`Filtypen understøttes ikke. Tilladt: ${IMPORT_EXTENSIONS.join(", ")}`));
  },
}).single("file");

function runUpload(req: Request, res: Response): Promise<void> {
  return new Promise((resolve, reject) => uploadMiddleware(req, res, (err: unknown) => (err ? reject(err) : resolve())));
}

// Sager og tilbud hører til en organisation; brugere uden org (fx platform admin) kan ikke importere.
function orgIdOf(res: Response): string | null {
  return (res.locals.user as User).orgId ?? null;
}

const mappingSchema = z.partialRecord(z.enum(IMPORT_FIELDS), z.string().max(200).nullable());

importRouter.post("/api/import/projects", requireSession, async (req, res) => {
  const orgId = orgIdOf(res);
  if (!orgId) return void res.status(403).json({ error: "Import kræver, at du tilhører en organisation." });
  try {
    await runUpload(req, res);
  } catch (err) {
    const message =
      err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE" ? "Filen er for stor (max 10 MB)."
      : err instanceof multer.MulterError ? 'Upload én fil ad gangen i feltet "file".'
      : err instanceof ImportUploadError ? err.message
      : "Upload fejlede.";
    if (!(err instanceof multer.MulterError || err instanceof ImportUploadError)) console.error("Import-upload fejlede:", err);
    return void res.status(400).json({ error: message });
  }
  if (!req.file) return void res.status(400).json({ error: "Ingen fil modtaget." });

  // Valgfri rettelse af mappingen som JSON i feltet "mapping", fx {"materials":"D"}.
  let overrides: MappingOverrides | undefined;
  if (typeof req.body?.mapping === "string" && req.body.mapping.trim()) {
    let raw: unknown;
    try {
      raw = JSON.parse(req.body.mapping);
    } catch {
      return void res.status(400).json({ error: "mapping skal være gyldig JSON." });
    }
    const parsed = mappingSchema.safeParse(raw);
    if (!parsed.success) return void res.status(400).json({ error: z.prettifyError(parsed.error) });
    overrides = parsed.data;
  }

  const fileName = originalName(req.file);
  let preview;
  try {
    preview = buildImportPreview(readImportSheet(req.file.buffer, fileName), overrides);
  } catch (err) {
    return void res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
  try {
    const context = await importContext(orgId, preview.projects);
    res.json({ fileName, ...preview, customers: context });
  } catch (err) {
    console.error("Import-preview fejlede:", err);
    res.status(500).json({ error: "Kunne ikke lave preview af importen." });
  }
});

// Samme form som previewets projects. Tal og datoer valideres igen, da de kommer fra klienten.
const nullableText = (max: number) => z.string().trim().max(max).nullable();
const amount = z.number().min(0).max(1_000_000_000).nullable();
export const confirmImportSchema = z.object({
  projects: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(300),
        address: z.string().trim().min(1).max(300),
        type: nullableText(100),
        squareMeters: z.number().positive().max(1_000_000).nullable(),
        customerName: nullableText(200),
        startDate: z.iso.date().nullable(),
        completedDate: z.iso.date().nullable(),
        total: amount,
        items: z
          .array(
            z.object({
              description: z.string().trim().min(1).max(1000),
              trade: nullableText(100),
              hours: z.number().min(0).max(100_000).nullable(),
              materials: amount,
              hourlyRate: amount,
            }),
          )
          .min(1)
          .max(200),
      }),
    )
    .min(1)
    .max(MAX_IMPORT_ROWS),
});

importRouter.post("/api/import/projects/confirm", requireSession, async (req, res) => {
  const orgId = orgIdOf(res);
  if (!orgId) return void res.status(403).json({ error: "Import kræver, at du tilhører en organisation." });
  const parsed = confirmImportSchema.safeParse(req.body);
  if (!parsed.success) return void res.status(400).json({ error: z.prettifyError(parsed.error) });

  try {
    const result = await importProjects(orgId, parsed.data.projects);
    await logAudit({
      org_id: orgId,
      user_id: res.locals.userId as string,
      connector: "construction",
      action: "import.projects",
      tool_name: "api_import_projects",
      description: `Sager importeret (${result.projects} sager, ${result.customersCreated} nye kunder, ${result.lineItems} linjeposter)`,
      input: { projects: parsed.data.projects.length },
      output: { ...result },
      confirmed: true,
      metadata: { channel: "api" },
    });
    res.json({ imported: { projects: result.projects, customers: result.customersCreated, customersReused: result.customersReused, lineItems: result.lineItems } });
  } catch (err) {
    console.error("Import fejlede:", err);
    res.status(500).json({ error: err instanceof Error ? err.message : "Importen fejlede." });
  }
});

import * as z from "zod/v4";
import { google } from "googleapis";
import type { ConnectorTool } from "../../tools/types.js";
import type { GoogleAuth } from "./auth.js";
import { MAX_READ_BYTES, formatGraphTime, formatSize, isTextFile } from "../../lib/format.js";
import { defineGoogleTool } from "./define.js";
import { logWarning } from "../../lib/log.js";

const driveIdInput = z.string().min(1).max(200).regex(/^[\w-]+$/, "Ugyldigt id");

export const listGoogleDriveSchema = z.object({
  folderId: driveIdInput.default("root").describe('Mappe-id (fra list_google_drive), eller "root" for Mit Drev'),
  maxResults: z.number().int().min(1).max(50).default(20).describe("Antal filer (max 50)"),
  query: z.string().min(1).max(500).optional().describe("Filtrer på tekst i filnavn eller indhold"),
});

export const readGoogleDocSchema = z.object({
  fileId: driveIdInput.describe("Fil-id fra list_google_drive eller search_google_drive"),
});

export const searchGoogleDriveSchema = z.object({
  query: z.string().min(1).max(500).describe("Søgetekst (filnavn eller indhold)"),
  maxResults: z.number().int().min(1).max(25).default(10).describe("Antal resultater (max 25)"),
});

// --- Google Drive ---

const DRIVE_FIELDS = "id,name,mimeType,size,modifiedTime,webViewLink,parents";
const GOOGLE_APPS_TYPES: Record<string, string> = {
  "application/vnd.google-apps.folder": "mappe",
  "application/vnd.google-apps.document": "Google Docs",
  "application/vnd.google-apps.spreadsheet": "Google Sheets",
  "application/vnd.google-apps.presentation": "Google Slides",
  "application/vnd.google-apps.form": "Google Forms",
  "application/vnd.google-apps.drawing": "Google Drawings",
  "application/vnd.google-apps.shortcut": "genvej",
  "application/pdf": "PDF",
};
// Google-formater har ingen fil at hente; de eksporteres til tekst (Sheets: kun første ark som CSV).
const GOOGLE_EXPORT_TYPES: Record<string, string> = {
  "application/vnd.google-apps.document": "text/plain",
  "application/vnd.google-apps.spreadsheet": "text/csv",
  "application/vnd.google-apps.presentation": "text/plain",
};

// Drive-forespørgsler bruger '...'-strenge; \ og ' skal escapes.
const driveQueryString = (value: string) => `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;

const driveType = (mime: string | null | undefined) =>
  !mime ? undefined : GOOGLE_APPS_TYPES[mime] ?? (mime.startsWith("image/") ? "billede" : mime.split("/").pop());

function toDriveSummary(f: any) {
  return {
    id: f.id,
    name: f.name,
    type: driveType(f.mimeType),
    size: f.size ? formatSize(Number(f.size)) : undefined,
    modified: formatGraphTime(f.modifiedTime ?? undefined),
    webViewLink: f.webViewLink,
  };
}

export async function listGoogleDrive(auth: GoogleAuth, { folderId, maxResults, query }: z.output<typeof listGoogleDriveSchema>): Promise<string> {
  const q = [`${driveQueryString(folderId)} in parents`, "trashed = false", query ? `fullText contains ${driveQueryString(query)}` : ""]
    .filter(Boolean)
    .join(" and ");
  const { data } = await google.drive({ version: "v3", auth }).files.list({
    q,
    pageSize: maxResults,
    fields: `files(${DRIVE_FIELDS})`,
    // Drive tillader ikke orderBy sammen med fullText-søgning.
    orderBy: query ? undefined : "folder,name",
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
  });
  const files = data.files ?? [];
  return files.length ? JSON.stringify(files.map(toDriveSummary), null, 2) : "Mappen er tom (eller intet matcher).";
}

export async function searchGoogleDrive(auth: GoogleAuth, { query, maxResults }: z.output<typeof searchGoogleDriveSchema>): Promise<string> {
  const drive = google.drive({ version: "v3", auth });
  const term = driveQueryString(query);
  const { data } = await drive.files.list({
    q: `(name contains ${term} or fullText contains ${term}) and trashed = false`,
    pageSize: maxResults,
    fields: `files(${DRIVE_FIELDS})`,
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
  });
  const files = data.files ?? [];
  if (files.length === 0) return `Ingen filer matcher "${query}".`;

  // Mappenavne slås op én gang pr. forælder; den fulde sti ville kræve et kald pr. niveau.
  const parentIds = [...new Set(files.flatMap((f) => f.parents ?? []))];
  const parentNames = new Map<string, string>();
  await Promise.all(
    parentIds.map(async (id) => {
      try {
        const { data: parent } = await drive.files.get({ fileId: id, fields: "name", supportsAllDrives: true });
        if (parent.name) parentNames.set(id, parent.name);
      } catch (err) {
        // Forælderen kan være delt uden adgang; filen vises uden mappe.
        logWarning("Google Drive: mappenavn kunne ikke hentes", err);
      }
    }),
  );
  return JSON.stringify(
    files.map((f) => ({ ...toDriveSummary(f), folder: f.parents?.map((id) => parentNames.get(id)).find(Boolean) })),
    null,
    2,
  );
}

const isTextMime = (mime: string) => mime.startsWith("text/") || /json|xml|csv|javascript|yaml/.test(mime);

export async function readGoogleDoc(auth: GoogleAuth, { fileId }: z.output<typeof readGoogleDocSchema>): Promise<string> {
  const drive = google.drive({ version: "v3", auth });
  const { data: f } = await drive.files.get({ fileId, fields: "id,name,mimeType,size,modifiedTime,webViewLink", supportsAllDrives: true });
  const mime = f.mimeType ?? "";
  const meta = { name: f.name, type: driveType(mime), size: f.size ? formatSize(Number(f.size)) : undefined, modified: formatGraphTime(f.modifiedTime ?? undefined), webViewLink: f.webViewLink };
  if (mime === "application/vnd.google-apps.folder") return `"${f.name}" er en mappe. Brug list_google_drive med folderId for at se indholdet.`;

  let bytes: Buffer;
  const exportType = GOOGLE_EXPORT_TYPES[mime];
  if (exportType) {
    const res = await drive.files.export({ fileId, mimeType: exportType }, { responseType: "arraybuffer" });
    bytes = Buffer.from(res.data as unknown as ArrayBuffer);
  } else if (isTextMime(mime) || isTextFile(f.name ?? "")) {
    if (Number(f.size) > MAX_READ_BYTES) {
      return JSON.stringify({ ...meta, note: "Filen er over 1 MB og kan ikke læses her. Åbn den via webViewLink." }, null, 2);
    }
    const res = await drive.files.get({ fileId, alt: "media", supportsAllDrives: true }, { responseType: "arraybuffer" });
    bytes = Buffer.from(res.data as unknown as ArrayBuffer);
  } else {
    return JSON.stringify({ ...meta, note: "Kun Google Docs/Sheets/Slides og tekstfiler kan læses. Åbn filen via webViewLink." }, null, 2);
  }

  // Eksporter kender vi ikke størrelsen på på forhånd, så de skæres ved 1 MB.
  const truncated = bytes.length > MAX_READ_BYTES;
  const content = bytes.subarray(0, MAX_READ_BYTES).toString("utf8").replace(/^﻿/, "");
  const note = [
    mime === "application/vnd.google-apps.spreadsheet" ? "Kun første ark er med (CSV)." : "",
    truncated ? "Afkortet ved 1 MB." : "",
  ].filter(Boolean).join(" ");
  return `${JSON.stringify(meta, null, 2)}\n\n--- Indhold ---\n${content}${note ? `\n\n[${note}]` : ""}`;
}

export const driveTools: ConnectorTool[] = [
  defineGoogleTool({
    name: "list_google_drive",
    description: "Viser filer i Google Drive",
    schema: listGoogleDriveSchema,
    annotations: { readOnlyHint: true },
    run: listGoogleDrive,
  }),
  defineGoogleTool({
    name: "read_google_doc",
    description: "Læser indholdet af et Google Docs dokument",
    schema: readGoogleDocSchema,
    annotations: { readOnlyHint: true },
    run: readGoogleDoc,
  }),
  defineGoogleTool({
    name: "search_google_drive",
    description: "Søger i Google Drive",
    schema: searchGoogleDriveSchema,
    annotations: { readOnlyHint: true },
    run: searchGoogleDrive,
  }),
];

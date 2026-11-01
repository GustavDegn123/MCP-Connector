import * as z from "zod/v4";
import type { ConnectorTool } from "../../tools/types.js";
import { GraphError, ResponseType } from "@microsoft/microsoft-graph-client";
import { MAX_READ_BYTES, TEXT_EXTENSIONS, formatGraphTime, formatSize, isTextFile } from "../../lib/format.js";
import { createGraphClient } from "./auth.js";
import { defineTool } from "./define.js";
import { logWarning, warnOnFailure } from "../../lib/log.js";

export const drivePathInput = z.string().max(1024);

export const listFilesSchema = z.object({
  path: drivePathInput.default("/").describe('Mappesti i OneDrive, fx "/" (roden) eller "Dokumenter/Projekter"'),
  top: z.number().int().min(1).max(50).default(20).describe("Antal filer (max 50)"),
});

export const readFileSchema = z.object({
  path: drivePathInput.min(1).describe('Filsti i OneDrive, fx "Dokumenter/noter.txt"'),
});

export const searchFilesSchema = z.object({
  query: z.string().min(1).max(500).describe("Søgetekst (filnavn eller indhold)"),
  top: z.number().int().min(1).max(25).default(10).describe("Antal resultater (max 25)"),
});

export const uploadFileSchema = z.object({
  path: drivePathInput.min(1).describe('Filsti inkl. filnavn, fx "Dokumenter/referat.md". Overskriver hvis filen findes'),
  content: z.string().max(1_000_000).describe("Filens tekstindhold"),
});

// --- OneDrive ---

export function cleanDrivePath(path: string): string {
  const segments = path.split("/").map((s) => s.trim()).filter(Boolean);
  if (segments.some((s) => s === "." || s === "..")) throw new Error('Stien må ikke indeholde "." eller ".."');
  return segments.join("/");
}

const ONEDRIVE = "/me/drive";

// Stier URL-kodes pr. segment, så mellemrum, # og ? i filnavne ikke ødelægger Graph-URL'en.
// drive er OneDrive (/me/drive) eller et SharePoint-dokumentbibliotek (/sites/{id}/drive).
export function driveUrl(path: string, suffix?: string, drive = ONEDRIVE): string {
  const clean = cleanDrivePath(path);
  if (!clean) return suffix ? `${drive}/root/${suffix}` : `${drive}/root`;
  const encoded = clean.split("/").map(encodeURIComponent).join("/");
  return suffix ? `${drive}/root:/${encoded}:/${suffix}` : `${drive}/root:/${encoded}`;
}

export function toFileSummary(f: any) {
  return {
    name: f.name,
    type: f.folder ? "mappe" : "fil",
    size: f.folder ? undefined : formatSize(f.size),
    items: f.folder?.childCount,
    modified: formatGraphTime(f.lastModifiedDateTime),
    webUrl: f.webUrl,
  };
}

// parentReference.path ser ud som "/drive/root:/Dokumenter" (OneDrive) eller "/drives/{id}/root:/Mappe" (SharePoint);
// den mangler ofte i søgeresultater.
export function parentFolder(f: any): string | undefined {
  const raw: string | undefined = f.parentReference?.path;
  const match = raw?.match(/^\/drives?(?:\/[^/]+)?\/root:(.*)$/);
  if (!match) return undefined;
  try {
    return decodeURIComponent(match[1]!) || "/";
  } catch {
    // Stien er ikke URL-kodet korrekt: den vises, som Graph leverede den.
    return match[1] || "/";
  }
}

export async function listFiles(accessToken: string, { path, top }: z.output<typeof listFilesSchema>): Promise<string> {
  const res = await createGraphClient(accessToken)
    .api(driveUrl(path, "children"))
    .top(top)
    .select("name,size,lastModifiedDateTime,folder,file,webUrl")
    .get();
  return JSON.stringify({ path: `/${cleanDrivePath(path)}`, items: (res.value ?? []).map(toFileSummary) }, null, 2);
}

export async function readFile(accessToken: string, { path }: z.output<typeof readFileSchema>): Promise<string> {
  return readDriveFile(accessToken, ONEDRIVE, path, "list_files");
}

// Fælles for OneDrive og SharePoint: kun tekstfiler under 1 MB læses, ellers metadata + webUrl.
export async function readDriveFile(accessToken: string, drive: string, path: string, listTool: string): Promise<string> {
  const client = createGraphClient(accessToken);
  const item = await client.api(driveUrl(path, undefined, drive)).select("name,size,file,folder,webUrl,lastModifiedDateTime").get();
  if (item.folder) return `"${path}" er en mappe. Brug ${listTool} for at se indholdet.`;

  const meta = {
    name: item.name,
    size: formatSize(item.size),
    modified: formatGraphTime(item.lastModifiedDateTime),
    mimeType: item.file?.mimeType,
    webUrl: item.webUrl,
  };
  // webUrl kræver login; Graphs pre-autentificerede download-URL deles ikke, da alle med linket kan hente filen.
  if (!isTextFile(item.name)) {
    return JSON.stringify({ ...meta, note: `Kun tekstfiler (${TEXT_EXTENSIONS.join(", ")}) kan læses. Åbn eller download filen via webUrl.` }, null, 2);
  }
  if (item.size > MAX_READ_BYTES) {
    return JSON.stringify({ ...meta, note: "Filen er over 1 MB og kan ikke læses her. Åbn eller download den via webUrl." }, null, 2);
  }

  const content: string = await client.api(driveUrl(path, "content", drive)).responseType(ResponseType.TEXT).get();
  return `${JSON.stringify(meta, null, 2)}\n\n--- Indhold ---\n${content}`;
}

const SEARCH_SELECT = "id,name,size,lastModifiedDateTime,webUrl,parentReference,folder";
// Filnavne-søgningen kigger i roden og i så mange af de senest ændrede mapper i roden.
const NAME_SEARCH_FOLDERS = 10;
const NAME_SEARCH_PAGE = 200;

const normalizeName = (value: string) => value.toLocaleLowerCase("da-DK").normalize("NFC");

// Graphs søgning kræver, at OneDrive har indekseret filen (kan tage timer for nye filer), og matcher kun hele ord
// og ordbegyndelser, så "rapport" ikke finder "Vurderingsrapport". Derfor også et direkte filnavne-opslag:
// alle søgeordene skal indgå et sted i navnet.
async function searchFileNames(client: ReturnType<typeof createGraphClient>, query: string): Promise<any[]> {
  const words = normalizeName(query).split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const matches = (f: any) => !f.folder && words.every((w) => normalizeName(f.name ?? "").includes(w));
  const children = async (url: string) => ((await client.api(url).top(NAME_SEARCH_PAGE).select(SEARCH_SELECT).get()).value ?? []) as any[];

  const root = await children("/me/drive/root/children");
  const folders = root
    .filter((f) => f.folder)
    .sort((a, b) => String(b.lastModifiedDateTime).localeCompare(String(a.lastModifiedDateTime)))
    .slice(0, NAME_SEARCH_FOLDERS);
  const nested = await Promise.allSettled(folders.map((f) => children(`/me/drive/items/${encodeURIComponent(f.id)}/children`)));
  return [...root, ...nested.flatMap((r) => (r.status === "fulfilled" ? r.value : []))]
    .filter(matches)
    .sort((a, b) => String(b.lastModifiedDateTime).localeCompare(String(a.lastModifiedDateTime)));
}

export async function searchFiles(accessToken: string, { query, top }: z.output<typeof searchFilesSchema>): Promise<string> {
  const client = createGraphClient(accessToken);
  const q = encodeURIComponent(query.replace(/'/g, "''"));
  const [indexed, byName] = await Promise.all([
    client.api(`/me/drive/root/search(q='${q}')`).top(top).select(SEARCH_SELECT).get().then((res: any) => (res.value ?? []) as any[]),
    // Filnavne-opslaget er et supplement; fejler det, bruges Graphs resultater alene.
    warnOnFailure(searchFileNames(client, query), "OneDrive: filnavne-søgning fejlede; kun den almindelige søgning bruges", [] as any[]),
  ]);

  // Navnetræffene først (de matcher søgeordet direkte i filnavnet), derefter Graphs øvrige fund.
  const seen = new Set<string>();
  const merged = [...byName, ...indexed].filter((f) => !seen.has(f.id) && seen.add(f.id)).slice(0, top);
  return JSON.stringify(merged.map((f: any) => ({ ...toFileSummary(f), folder: parentFolder(f) })), null, 2);
}

export async function uploadFile(accessToken: string, { path, content }: z.output<typeof uploadFileSchema>): Promise<string> {
  const clean = cleanDrivePath(path);
  const name = clean.split("/").at(-1) ?? "";
  if (!clean) throw new Error("Angiv en filsti inkl. filnavn, fx Dokumenter/noter.txt");
  // Kun tekstformater, så en Word- eller Excel-fil ikke kan overskrives med ren tekst.
  if (!isTextFile(name)) throw new Error(`Kun tekstfiler kan gemmes (${TEXT_EXTENSIONS.join(", ")}).`);

  const item = await createGraphClient(accessToken)
    .api(driveUrl(clean, "content"))
    .header("Content-Type", "text/plain; charset=utf-8")
    .put(Buffer.from(content, "utf8"));
  return JSON.stringify({ status: "Filen er gemt", name: item.name, path: `/${clean}`, size: formatSize(item.size), webUrl: item.webUrl }, null, 2);
}

// Til bekræftelsesboksen: true/false, eller undefined hvis det ikke kunne afgøres.
export async function driveFileExists(accessToken: string, path: string): Promise<boolean | undefined> {
  try {
    await createGraphClient(accessToken).api(driveUrl(path)).select("id").get();
    return true;
  } catch (err) {
    if (err instanceof GraphError && err.statusCode === 404) return false;
    logWarning("OneDrive: kunne ikke afgøre, om filen findes", err);
    return undefined;
  }
}

export const onedriveTools: ConnectorTool[] = [
  defineTool({
    name: "list_files",
    description: "Viser filer og mapper i OneDrive",
    schema: listFilesSchema,
    annotations: { readOnlyHint: true },
    run: listFiles,
  }),
  defineTool({
    name: "read_file",
    description: "Læser indholdet af en tekstfil fra OneDrive (.txt, .md, .csv, .json, .xml, .html, .log; max 1 MB)",
    schema: readFileSchema,
    annotations: { readOnlyHint: true },
    run: readFile,
  }),
  defineTool({
    name: "search_files",
    description: "Søger i OneDrive-filer på navn og indhold",
    schema: searchFilesSchema,
    annotations: { readOnlyHint: true },
    run: searchFiles,
  }),
  defineTool({
    name: "upload_file",
    auditAction: "file.upload",
    description: "Opretter eller overskriver en tekstfil i OneDrive",
    schema: uploadFileSchema,
    annotations: { destructiveHint: true },
    run: uploadFile,
  }),
];

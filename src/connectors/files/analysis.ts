import { readFile, rm } from "node:fs/promises";
import { extname } from "node:path";
import * as XLSX from "xlsx";

// Grænser, så en stor fil hverken fylder serverens hukommelse eller Claudes kontekst.
export const MAX_ROWS = 500;
export const MAX_COLUMNS = 50;
const MAX_SHEETS = 20;
const MAX_TEXT_CHARS = 200_000;
const MAX_CELL_CHARS = 500;

export type Cell = string | number | boolean | null;

export interface ParsedSheet {
  name: string;
  headers: string[];
  rows: Cell[][];
  // Antal datarækker i filen (uden overskriftsrækken), også dem der er skåret fra.
  totalRows: number;
}

export interface ParsedFile {
  sheets: ParsedSheet[];
  // Kun for tekstfiler (og JSON der ikke er en tabel).
  text?: string;
  truncated: boolean;
}

export const ALLOWED_EXTENSIONS = [".csv", ".xlsx", ".xls", ".json", ".txt", ".md", ".log"];

// --- Tekst og CSV ---

// Danske CSV-eksporter fra Excel er ofte Windows-1252; UTF-8 prøves først.
export function decodeText(buffer: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer).replace(/^﻿/, "");
  } catch {
    // Ikke gyldig UTF-8: forventet for Windows-1252-filer, som så dekodes sådan (ikke en fejl).
    return new TextDecoder("windows-1252").decode(buffer);
  }
}

// Dansk Excel bruger semikolon; det tegn der optræder flest gange uden for anførselstegn i første linje vinder.
export function detectDelimiter(text: string): string {
  const firstLine = text.split(/\r?\n/).find((line) => line.trim()) ?? "";
  let best = ",";
  let bestCount = 0;
  for (const delimiter of [";", ",", "\t", "|"]) {
    let count = 0;
    let quoted = false;
    for (const ch of firstLine) {
      if (ch === '"') quoted = !quoted;
      else if (ch === delimiter && !quoted) count++;
    }
    if (count > bestCount) [best, bestCount] = [delimiter, count];
  }
  return best;
}

// RFC 4180: felter i anførselstegn kan indeholde skilletegn, linjeskift og "" for et anførselstegn.
export function parseCsv(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        quoted = false;
      } else {
        field += ch;
      }
    } else if (ch === '"' && field === "") {
      quoted = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

// --- Tabeller ---

function normalizeCell(value: unknown): Cell {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "number" || typeof value === "boolean") return value;
  const text = value instanceof Date ? value.toISOString() : typeof value === "object" ? JSON.stringify(value) : String(value);
  return text.length > MAX_CELL_CHARS ? `${text.slice(0, MAX_CELL_CHARS)}…` : text;
}

const isEmptyRow = (row: unknown[]) => row.every((v) => v === null || v === undefined || v === "");

// Første række er overskrifter. totalRows kan angives, når kilden allerede er afkortet (SheetJS sheetRows).
function toSheet(name: string, matrix: unknown[][], totalRows?: number): { sheet: ParsedSheet; truncated: boolean } {
  const nonEmpty = matrix.filter((row) => !isEmptyRow(row));
  const [headerRow = [], ...dataRows] = nonEmpty;
  const width = Math.max(headerRow.length, ...dataRows.map((r) => r.length), 0);
  const columns = Math.min(width, MAX_COLUMNS);

  const headers = Array.from({ length: columns }, (_, i) => {
    const h = headerRow[i];
    return h === null || h === undefined || h === "" ? `Kolonne ${i + 1}` : String(h).trim();
  });
  const rows = dataRows.slice(0, MAX_ROWS).map((r) => Array.from({ length: columns }, (_, i) => normalizeCell(r[i])));
  const total = Math.max(totalRows ?? dataRows.length, dataRows.length);
  return {
    sheet: { name, headers, rows, totalRows: total },
    truncated: total > rows.length || width > columns,
  };
}

// Excels standard-datoformat vises som amerikansk m/d/yy; datoceller skrives om til entydige ISO-datoer.
function isoDates(ws: XLSX.WorkSheet): void {
  for (const row of ws["!data"] ?? []) {
    for (const cell of row ?? []) {
      if (cell?.t !== "n" || !cell.z || !XLSX.SSF.is_date(cell.z)) continue;
      const value = cell.v as number;
      cell.w = XLSX.SSF.format(value % 1 === 0 ? "yyyy-mm-dd" : "yyyy-mm-dd hh:mm", value);
    }
  }
}

function parseWorkbook(buffer: Buffer): ParsedFile {
  // sheetRows stopper parsingen efter MAX_ROWS datarækker; !fullref husker arkets fulde størrelse.
  const workbook = XLSX.read(buffer, { type: "buffer", sheetRows: MAX_ROWS + 1, dense: true, cellNF: true });
  const sheets: ParsedSheet[] = [];
  let truncated = workbook.SheetNames.length > MAX_SHEETS;

  for (const name of workbook.SheetNames.slice(0, MAX_SHEETS)) {
    const ws = workbook.Sheets[name]!;
    isoDates(ws);
    const matrix = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, defval: null, raw: false, blankrows: false });
    const fullRef = ws["!fullref"] ?? ws["!ref"];
    const fullRows = fullRef ? XLSX.utils.decode_range(fullRef).e.r - XLSX.utils.decode_range(fullRef).s.r : undefined;
    const result = toSheet(name, matrix, fullRows);
    sheets.push(result.sheet);
    truncated ||= result.truncated;
  }
  return { sheets, truncated };
}

function parseJson(text: string): ParsedFile {
  const data: unknown = JSON.parse(text);
  const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

  if (Array.isArray(data) && data.length > 0 && data.every(isRecord)) {
    const keys: string[] = [];
    for (const item of data) for (const key of Object.keys(item)) if (!keys.includes(key)) keys.push(key);
    const { sheet, truncated } = toSheet("data", [keys, ...data.map((item) => keys.map((k) => item[k]))]);
    return { sheets: [sheet], truncated };
  }
  if (Array.isArray(data) && data.length > 0 && data.every(Array.isArray)) {
    const { sheet, truncated } = toSheet("data", data as unknown[][]);
    return { sheets: [sheet], truncated };
  }
  return asText(JSON.stringify(data, null, 2));
}

function asText(text: string): ParsedFile {
  const truncated = text.length > MAX_TEXT_CHARS;
  return { sheets: [], text: truncated ? text.slice(0, MAX_TEXT_CHARS) : text, truncated };
}

export async function parseUploadedFile(filePath: string, mimeType: string): Promise<ParsedFile> {
  const buffer = await readFile(filePath);
  const ext = extname(filePath).toLowerCase();

  if (ext === ".xlsx" || ext === ".xls" || mimeType.includes("spreadsheetml") || mimeType === "application/vnd.ms-excel") {
    return parseWorkbook(buffer);
  }
  const text = decodeText(buffer);
  if (ext === ".csv" || mimeType === "text/csv") {
    const { sheet, truncated } = toSheet("data", parseCsv(text, detectDelimiter(text)));
    return { sheets: [sheet], truncated };
  }
  if (ext === ".json" || mimeType === "application/json") {
    try {
      return parseJson(text);
    } catch (err) {
      throw new Error(`Ugyldig JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return asText(text);
}

// --- Tekst til Claude ---

const cellText = (v: Cell) => (v === null ? "" : String(v).replace(/\s*\n\s*/g, " ").replace(/\|/g, "\\|"));

// Tabeller som " | "-separerede linjer (kompakt og let at læse for Claude). maxChars deles ligeligt mellem arkene,
// så et stort første ark ikke skjuler de andre.
export function formatParsedFile(parsed: ParsedFile, maxChars: number): string {
  if (parsed.text !== undefined) {
    const cut = parsed.text.length > maxChars;
    const body = cut ? parsed.text.slice(0, maxChars) : parsed.text;
    return parsed.truncated || cut ? `${body}\n\n[Afkortet: kun starten af filen er med.]` : body;
  }

  const budget = Math.floor(maxChars / Math.max(1, parsed.sheets.length));
  let cut = false;
  const parts = parsed.sheets.map((sheet) => {
    const lines: string[] = [];
    let used = 0;
    for (const row of sheet.rows) {
      const line = row.map(cellText).join(" | ");
      if (used + line.length > budget) {
        cut = true;
        break;
      }
      used += line.length + 1;
      lines.push(line);
    }
    const shown = `viser ${lines.length} af ${sheet.totalRows} rækker, ${sheet.headers.length} kolonner`;
    return [`## Ark: ${sheet.name} (${shown})`, sheet.headers.map(cellText).join(" | "), ...lines].join("\n");
  });
  const notes: string[] = [];
  if (parsed.truncated) notes.push(`filen er afkortet til max ${MAX_ROWS} rækker og ${MAX_COLUMNS} kolonner pr. ark`);
  if (cut) notes.push("visningen er skåret yderligere ned for at passe i konteksten");
  return notes.length ? `${parts.join("\n\n")}\n\n[Bemærk: ${notes.join("; ")}.]` : parts.join("\n\n");
}

// --- Uploadede filer: holdes i hukommelsen i en time ---

export interface UploadedFile {
  id: string;
  userId: string;
  path: string;
  name: string;
  mimeType: string;
  parsedData: ParsedFile;
  uploadedAt: number;
}

const UPLOAD_TTL_MS = 60 * 60 * 1000;
const MAX_UPLOADS_PER_USER = 10;
const uploads = new Map<string, UploadedFile>();

function removeUpload(file: UploadedFile): void {
  uploads.delete(file.id);
  rm(file.path, { force: true }).catch((err) => console.error("Kunne ikke slette uploadet fil:", err));
}

export function saveUpload(file: UploadedFile): void {
  // Ældste fil smides ud, så én bruger ikke kan fylde hukommelsen.
  const own = [...uploads.values()].filter((f) => f.userId === file.userId).sort((a, b) => a.uploadedAt - b.uploadedAt);
  for (const old of own.slice(0, Math.max(0, own.length - MAX_UPLOADS_PER_USER + 1))) removeUpload(old);
  uploads.set(file.id, file);
}

// Kun ejeren kan slå sin fil op; udløbne filer behandles som ikke-eksisterende.
export function getUpload(id: string, userId: string): UploadedFile | undefined {
  const file = uploads.get(id);
  if (!file || file.userId !== userId) return undefined;
  if (Date.now() - file.uploadedAt > UPLOAD_TTL_MS) {
    removeUpload(file);
    return undefined;
  }
  return file;
}

setInterval(() => {
  const cutoff = Date.now() - UPLOAD_TTL_MS;
  for (const file of uploads.values()) if (file.uploadedAt < cutoff) removeUpload(file);
}, 10 * 60 * 1000).unref();

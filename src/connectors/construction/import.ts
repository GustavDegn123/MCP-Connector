import { extname } from "node:path";
import * as XLSX from "xlsx";
import { decodeText, detectDelimiter, parseCsv } from "../files/analysis.js";
import { normalizeProjectType } from "../../db/projects.js";

// Import af historiske sager fra Excel/CSV: læser første ark, mapper kolonner til felter (automatisk eller rettet af brugeren)
// og grupperer rækkerne til sager med linjeposter. Intet gemmes her; det gør db/project-import.ts, når brugeren har bekræftet.
// Bruges af POST /api/import/projects (api/import.ts) og af preview_import/confirm_import i chatten (tools.ts).

export const IMPORT_EXTENSIONS = [".xlsx", ".xls", ".csv"];
export const MAX_IMPORT_ROWS = 2000;
const SAMPLE_SIZE = 5;
const MAX_SKIPPED_SHOWN = 10;

export const IMPORT_FIELDS = [
  "address", "title", "type", "squareMeters", "customer", "status", "startDate", "endDate",
  "total", "hours", "materials", "description", "trade", "hourlyRate",
] as const;
export type ImportField = (typeof IMPORT_FIELDS)[number];

export const FIELD_LABELS: Record<ImportField, string> = {
  address: "Adresse",
  title: "Sagsnavn",
  type: "Projekttype",
  squareMeters: "m²",
  customer: "Kunde",
  status: "Status",
  startDate: "Startdato",
  endDate: "Slutdato",
  total: "Total",
  hours: "Timer",
  materials: "Materialer",
  description: "Beskrivelse",
  trade: "Fag",
  hourlyRate: "Timepris",
};

// Overskrifter, der genkendes pr. felt (normaliseret: små bogstaver, ² → 2, tegnsætning → mellemrum).
const SYNONYMS: Record<ImportField, string[]> = {
  address: ["adresse", "address", "sagsadresse", "arbejdsadresse", "adr", "vej"],
  title: ["sagsnavn", "sag", "titel", "title", "projektnavn", "projekt", "opgave"],
  type: ["type", "projekttype", "sagstype", "opgavetype", "arbejdstype", "kategori"],
  squareMeters: ["m2", "kvm", "kvadratmeter", "areal", "størrelse", "square meters", "sqm"],
  customer: ["kunde", "kundenavn", "customer", "bygherre", "klient", "client"],
  status: ["status", "sagsstatus"],
  startDate: ["dato", "startdato", "date", "start", "start dato", "oprettet", "påbegyndt"],
  endDate: ["slutdato", "afsluttet", "slut", "slut dato", "færdig", "afleveret", "afleveringsdato", "completed", "end date"],
  total: ["total", "tilbudspris", "pris", "beløb", "samlet pris", "totalpris", "total pris", "price", "fakturabeløb"],
  hours: ["timer", "hours", "timeforbrug", "antal timer", "arbejdstimer", "tid"],
  materials: ["materialer", "materials", "materiale", "materialeforbrug", "materialepris"],
  description: ["beskrivelse", "description", "linjetekst", "tekst", "post", "ydelse"],
  trade: ["fag", "trade", "faggruppe", "håndværk"],
  hourlyRate: ["timepris", "hourly rate", "timesats", "sats", "timeløn", "pris pr time", "rate"],
};

const normalizeHeader = (value: string) => value.toLowerCase().replace(/²/g, "2").replace(/[^a-z0-9æøå]+/g, " ").trim();

// --- Filen ---

export interface ImportSheet {
  name: string;
  headers: string[];
  // Celleværdier som i filen: tal og datoer fra Excel, tekst fra CSV.
  rows: unknown[][];
  // Rækkenummeret i regnearket for hver række (til "række 14 mangler adresse").
  rowNumbers: number[];
}

const isEmpty = (v: unknown) => v === null || v === undefined || (typeof v === "string" && v.trim() === "");

// Første ark; første ikke-tomme række er overskrifter. Kaster ved ukendt filtype eller for mange rækker.
export function readImportSheet(buffer: Buffer, fileName: string): ImportSheet {
  const ext = extname(fileName).toLowerCase();
  let name = "data";
  let matrix: unknown[][];
  if (ext === ".csv") {
    const text = decodeText(buffer);
    matrix = parseCsv(text, detectDelimiter(text));
  } else if (ext === ".xlsx" || ext === ".xls") {
    // cellDates giver datoceller som Date; raw giver tal som tal (ikke Excels formaterede tekst).
    const workbook = XLSX.read(buffer, { type: "buffer", cellDates: true, dense: true, sheetRows: MAX_IMPORT_ROWS + 50 });
    name = workbook.SheetNames[0] ?? name;
    const ws = workbook.Sheets[name];
    if (!ws) throw new Error("Filen har ingen ark.");
    matrix = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, defval: null, raw: true, blankrows: true });
  } else {
    throw new Error(`Filtypen understøttes ikke til import. Tilladt: ${IMPORT_EXTENSIONS.join(", ")}`);
  }

  const headerIndex = matrix.findIndex((row) => !row.every(isEmpty));
  if (headerIndex < 0) throw new Error("Filen er tom.");
  const headerRow = matrix[headerIndex]!;
  const rows: unknown[][] = [];
  const rowNumbers: number[] = [];
  matrix.slice(headerIndex + 1).forEach((row, i) => {
    if (row.every(isEmpty)) return;
    rows.push(row);
    rowNumbers.push(headerIndex + 2 + i);
  });
  if (rows.length > MAX_IMPORT_ROWS) throw new Error(`Filen har mere end ${MAX_IMPORT_ROWS} rækker. Del den op i flere filer.`);
  const width = Math.max(headerRow.length, ...rows.map((r) => r.length));
  const headers = Array.from({ length: width }, (_, i) => (isEmpty(headerRow[i]) ? `Kolonne ${columnLetter(i)}` : String(headerRow[i]).trim()));
  return { name, headers, rows, rowNumbers };
}

export function columnLetter(index: number): string {
  let letter = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) letter = String.fromCharCode(65 + ((n - 1) % 26)) + letter;
  return letter;
}

function columnIndex(letter: string): number {
  return [...letter.toUpperCase()].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
}

// --- Værdier ---

// Både "1.234,50" (dansk), "1,234.50" (engelsk), "1234,5" og "1234.5"; "kr.", "m²", ",-" og mellemrum ignoreres.
export function parseNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  let s = value.replace(/kr\.?|dkk|m²|m2/gi, "").replace(/,-$/, "").replace(/[^0-9.,-]/g, "");
  if (!/\d/.test(s)) return null;
  const lastDot = s.lastIndexOf(".");
  const lastComma = s.lastIndexOf(",");
  if (lastDot >= 0 && lastComma >= 0) {
    // Det sidste skilletegn er decimaltegnet; det andet er tusindtalsseparator.
    const decimal = lastDot > lastComma ? "." : ",";
    s = s.split(decimal === "." ? "," : ".").join("").replace(",", ".");
  } else if (lastComma >= 0) {
    // Flere kommaer er tusindtal ("1,234,567"); ét komma er dansk decimaltegn.
    s = (s.match(/,/g)!.length > 1 ? s.replace(/,/g, "") : s.replace(",", "."));
  } else if (lastDot >= 0) {
    // Flere punktummer, eller "12.500", er danske tusindtal; ellers decimaltegn.
    if (s.match(/\./g)!.length > 1 || /^-?\d{1,3}\.\d{3}$/.test(s)) s = s.replace(/\./g, "");
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

const pad = (n: number) => String(n).padStart(2, "0");
function validDate(y: number, m: number, d: number): string | null {
  if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCMonth() === m - 1 ? `${y}-${pad(m)}-${pad(d)}` : null;
}

// YYYY-MM-DD fra en Excel-dato, et Excel-serienummer, ISO-tekst eller dansk dag-først (14-03-2025, 14.3.25, 14/3/2025).
export function parseDate(value: unknown): string | null {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    // SheetJS laver datoen ved lokal eller UTC-midnat afhængigt af miljøet; +12 timer giver samme kalenderdag i begge.
    return new Date(value.getTime() + 12 * 3600_000).toISOString().slice(0, 10);
  }
  if (typeof value === "number" && value > 20_000 && value < 80_000) {
    const d = XLSX.SSF.parse_date_code(value);
    return d ? validDate(d.y, d.m, d.d) : null;
  }
  if (typeof value !== "string") return null;
  const s = value.trim();
  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (iso) return validDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const dmy = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{2}|\d{4})$/);
  if (dmy) {
    const year = dmy[3]!.length === 2 ? 2000 + Number(dmy[3]) : Number(dmy[3]);
    return validDate(year, Number(dmy[2]), Number(dmy[1]));
  }
  return null;
}

function text(value: unknown): string | null {
  if (isEmpty(value)) return null;
  if (value instanceof Date) return parseDate(value);
  return String(value).replace(/\s+/g, " ").trim().slice(0, 1000);
}

// --- Kolonnemapping ---

export type ImportMapping = Partial<Record<ImportField, number>>;
// Felt → kolonnebogstav ("D") eller overskrift ("Materialer"); null fjerner feltet fra mappingen.
export type MappingOverrides = Partial<Record<ImportField, string | null>>;

// Hver kolonne og hvert felt bruges højst én gang; de stærkeste match vælges først
// (præcis overskrift > helt ord i overskriften > del af et langt ord, fx "materiale" i "Materialepris").
export function detectMapping(headers: string[]): ImportMapping {
  const candidates: { field: ImportField; column: number; score: number }[] = [];
  headers.forEach((header, column) => {
    const h = normalizeHeader(header);
    if (!h) return;
    for (const field of IMPORT_FIELDS) {
      for (const synonym of SYNONYMS[field]) {
        const score =
          h === synonym ? 1000 + synonym.length
          : ` ${h} `.includes(` ${synonym} `) ? 100 + synonym.length
          : synonym.length >= 5 && h.includes(synonym) ? synonym.length
          : 0;
        if (score) candidates.push({ field, column, score });
      }
    }
  });
  candidates.sort((a, b) => b.score - a.score || a.column - b.column);
  const mapping: ImportMapping = {};
  const usedColumns = new Set<number>();
  for (const { field, column } of candidates) {
    if (mapping[field] !== undefined || usedColumns.has(column)) continue;
    mapping[field] = column;
    usedColumns.add(column);
  }
  return mapping;
}

// Brugerens rettelser oven på den automatiske mapping. En kolonne, der flyttes til et nyt felt, fjernes fra det gamle
// ("kolonne D er materialer, ikke total").
export function applyOverrides(headers: string[], mapping: ImportMapping, overrides: MappingOverrides = {}): ImportMapping {
  const result: ImportMapping = { ...mapping };
  for (const [field, ref] of Object.entries(overrides) as [ImportField, string | null | undefined][]) {
    if (ref === undefined) continue;
    if (ref === null || ref.trim() === "") {
      delete result[field];
      continue;
    }
    const trimmed = ref.trim();
    let column = headers.findIndex((h) => normalizeHeader(h) === normalizeHeader(trimmed));
    if (column < 0 && /^[a-z]{1,2}$/i.test(trimmed)) column = columnIndex(trimmed);
    if (column < 0 || column >= headers.length) {
      throw new Error(`Kolonnen '${trimmed}' findes ikke. Kolonner: ${headers.map((h, i) => `${columnLetter(i)}=${h}`).join(", ")}`);
    }
    for (const other of IMPORT_FIELDS) if (result[other] === column) delete result[other];
    result[field] = column;
  }
  return result;
}

// --- Sager ---

export interface ImportItem {
  description: string;
  trade: string | null;
  hours: number | null;
  materials: number | null;
  hourlyRate: number | null;
}

export interface ImportProject {
  title: string;
  address: string;
  type: string | null;
  squareMeters: number | null;
  customerName: string | null;
  // YYYY-MM-DD
  startDate: string | null;
  completedDate: string | null;
  // Tilbudsprisen i DKK; gemmes som quotes.total_amount.
  total: number | null;
  items: ImportItem[];
  sourceRows: number[];
}

export interface ImportPreview {
  sheet: string;
  totalRows: number;
  projectCount: number;
  customerCount: number;
  lineItemCount: number;
  mapping: { field: ImportField; label: string; column: string; header: string }[];
  unmappedColumns: { column: string; header: string }[];
  skippedRows: { row: number; reason: string }[];
  skippedRowCount: number;
  warnings: string[];
  sample: ImportProject[];
  projects: ImportProject[];
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const COMPLETED_STATUS_WORDS = /afslut|færdig|faerdig|afleveret|done|completed|lukket|faktureret|betalt/i;

export function itemTotal(item: ImportItem): number {
  return (item.hours ?? 0) * (item.hourlyRate ?? 0) + (item.materials ?? 0);
}

export function buildImportPreview(sheet: ImportSheet, overrides?: MappingOverrides): ImportPreview {
  const mapping = applyOverrides(sheet.headers, detectMapping(sheet.headers), overrides);
  if (mapping.address === undefined) {
    throw new Error(
      `Fandt ingen adresse-kolonne. Angiv hvilken kolonne der er adressen. Kolonner: ${sheet.headers.map((h, i) => `${columnLetter(i)}=${h}`).join(", ")}`,
    );
  }

  const cell = (row: unknown[], field: ImportField) => (mapping[field] === undefined ? undefined : row[mapping[field]!]);
  const unreadable = new Map<ImportField, number>();
  const number = (row: unknown[], field: ImportField) => {
    const raw = cell(row, field);
    if (isEmpty(raw)) return null;
    const n = parseNumber(raw);
    if (n === null) unreadable.set(field, (unreadable.get(field) ?? 0) + 1);
    return n;
  };
  const date = (row: unknown[], field: ImportField) => {
    const raw = cell(row, field);
    if (isEmpty(raw)) return null;
    const d = parseDate(raw);
    if (d === null) unreadable.set(field, (unreadable.get(field) ?? 0) + 1);
    return d;
  };

  // Rækker med samme sagsnavn (eller adresse, uden sagsnavn) er linjeposter på samme sag.
  const groups = new Map<string, { rows: unknown[][]; rowNumbers: number[] }>();
  const skipped: { row: number; reason: string }[] = [];
  sheet.rows.forEach((row, i) => {
    const address = text(cell(row, "address"));
    if (!address) return void skipped.push({ row: sheet.rowNumbers[i]!, reason: "mangler adresse" });
    const key = normalizeHeader(text(cell(row, "title")) ?? address);
    const group = groups.get(key) ?? { rows: [], rowNumbers: [] };
    group.rows.push(row);
    group.rowNumbers.push(sheet.rowNumbers[i]!);
    groups.set(key, group);
  });

  let otherStatus = 0;
  let rateMismatch = 0;
  const projects: ImportProject[] = [...groups.values()].map(({ rows, rowNumbers }) => {
    const first = <T>(pick: (row: unknown[]) => T | null) => rows.map(pick).find((v) => v !== null) ?? null;
    const status = first((r) => text(cell(r, "status")));
    if (status && !COMPLETED_STATUS_WORDS.test(status)) otherStatus++;

    let total: number | null = null;
    const items: ImportItem[] = rows.map((row, i) => {
      const hours = number(row, "hours");
      const materials = number(row, "materials");
      const rowTotal = number(row, "total");
      const fileRate = number(row, "hourlyRate");
      // Uden timepris udledes den af totalen, så linjens total (timer × timepris + materialer) passer med tilbudsprisen.
      const derivedRate = rowTotal !== null && hours && hours > 0 && rowTotal >= (materials ?? 0) ? round2((rowTotal - (materials ?? 0)) / hours) : null;
      if (fileRate !== null && rowTotal !== null && hours && Math.abs(hours * fileRate + (materials ?? 0) - rowTotal) > Math.max(1, rowTotal * 0.01)) rateMismatch++;
      const item: ImportItem = {
        description: text(cell(row, "description")) ?? (rows.length === 1 ? "Samlet opgave" : `Linje ${i + 1}`),
        trade: text(cell(row, "trade")),
        hours,
        materials,
        hourlyRate: fileRate ?? derivedRate,
      };
      const line = rowTotal ?? (item.hours !== null || item.materials !== null ? itemTotal(item) : null);
      if (line !== null) total = round2((total ?? 0) + line);
      return item;
    });

    const starts = rows.map((r) => date(r, "startDate")).filter((d): d is string => d !== null).sort();
    const ends = rows.map((r) => date(r, "endDate")).filter((d): d is string => d !== null).sort();
    const address = first((r) => text(cell(r, "address")))!;
    const type = first((r) => text(cell(r, "type")));
    const squareMeters = first((r) => {
      const n = number(r, "squareMeters");
      return n !== null && n > 0 ? n : null;
    });
    return {
      title: first((r) => text(cell(r, "title"))) ?? address,
      address,
      type: type ? normalizeProjectType(type) : null,
      squareMeters,
      customerName: first((r) => text(cell(r, "customer"))),
      startDate: starts[0] ?? null,
      completedDate: ends.at(-1) ?? starts.at(-1) ?? null,
      total,
      items,
      sourceRows: rowNumbers,
    };
  });

  const warnings: string[] = [];
  for (const [field, count] of unreadable) warnings.push(`${count} værdier i kolonnen ${FIELD_LABELS[field]} kunne ikke læses og er udeladt.`);
  if (mapping.type === undefined) warnings.push("Ingen projekttype-kolonne: sagerne kan ikke indgå i statistikken pr. projekttype.");
  if (mapping.squareMeters === undefined) warnings.push("Ingen m²-kolonne: pris pr. m² kan ikke beregnes for de importerede sager.");
  if (mapping.total === undefined && mapping.hourlyRate === undefined) warnings.push("Hverken total eller timepris: tilbudsprisen bliver kun materialerne.");
  if (otherStatus) warnings.push(`${otherStatus} sager har en anden status i filen end afsluttet; alle importeres som afsluttede.`);
  if (rateMismatch) warnings.push(`${rateMismatch} linjer har en timepris, der ikke passer med totalen; totalen bruges som tilbudspris.`);
  const withoutDate = projects.filter((p) => !p.completedDate).length;
  if (withoutDate) warnings.push(`${withoutDate} sager har ingen dato; de får importdatoen som afslutningsdato.`);

  const mapped = new Set(Object.values(mapping));
  return {
    sheet: sheet.name,
    totalRows: sheet.rows.length,
    projectCount: projects.length,
    customerCount: new Set(projects.map((p) => p.customerName?.toLowerCase()).filter(Boolean)).size,
    lineItemCount: projects.reduce((n, p) => n + p.items.length, 0),
    mapping: (Object.entries(mapping) as [ImportField, number][])
      .sort((a, b) => a[1] - b[1])
      .map(([field, column]) => ({ field, label: FIELD_LABELS[field], column: columnLetter(column), header: sheet.headers[column]! })),
    unmappedColumns: sheet.headers.flatMap((header, i) => (mapped.has(i) ? [] : [{ column: columnLetter(i), header }])),
    skippedRows: skipped.slice(0, MAX_SKIPPED_SHOWN),
    skippedRowCount: skipped.length,
    warnings,
    sample: projects.slice(0, SAMPLE_SIZE),
    projects,
  };
}

// "A=Adresse, B=Projekttype, ..." til chatten og bekræftelseskortet.
export function mappingText(preview: Pick<ImportPreview, "mapping">): string {
  return preview.mapping.map((m) => `${m.column}=${m.label}${normalizeHeader(m.header) === normalizeHeader(m.label) ? "" : ` ('${m.header}')`}`).join(", ");
}

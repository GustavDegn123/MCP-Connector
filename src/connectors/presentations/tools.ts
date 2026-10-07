import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";
import * as pptxgen from "pptxgenjs";
import * as z from "zod/v4";
import { type ConnectorTool, defineOpenTool } from "../../tools/types.js";
import { DEFAULT_TIME_ZONE } from "../../lib/format.js";
import { SERVER_URL } from "../../lib/env.js";

// generate_presentation: AI'en beslutter indholdet og sender strukturerede slides; toolet laver kun PowerPoint-filen.
// Filerne gemmes pr. bruger og serveres af api/presentations.ts, som kræver login og kun giver ejeren adgang.

// Ligger ved siden af dist/ og src/ (samme mønster som public/); kan flyttes med PRESENTATIONS_DIR.
export const PRESENTATIONS_DIR = process.env.PRESENTATIONS_DIR
  ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "presentations");

export const PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

// Gamle præsentationer ryddes op, når brugeren laver en ny.
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

// Filnavnet: dato, slug af titlen og et tilfældigt suffix, så URL'en ikke kan gættes.
export const PRESENTATION_FILE = /^\d{4}-\d{2}-\d{2}-[a-z0-9-]{1,60}-[a-f0-9]{8}\.pptx$/;

// Mappenavnet afslører ikke emailen.
export function ownerDir(userId: string): string {
  return path.join(PRESENTATIONS_DIR, createHash("sha256").update(userId.trim().toLowerCase()).digest("hex").slice(0, 24));
}

const text = (max: number) => z.string().trim().min(1).max(max);

export const generatePresentationSchema = z.object({
  title: text(200).describe("Præsentationens titel"),
  slides: z
    .array(
      z.object({
        title: text(200).describe("Slide-overskrift"),
        bullets: z.array(text(500)).max(8).optional().describe("Punkter, helst højst 4-5"),
        table: z
          .object({
            headers: z.array(z.string().trim().max(100)).min(1).max(8).describe("Kolonneoverskrifter"),
            rows: z.array(z.array(z.string().trim().max(200)).max(8)).max(30).describe("Rækker; samme antal celler som headers"),
          })
          .optional()
          .describe("Tabel til taldata; lange tabeller fortsætter automatisk på flere slides"),
        note: z.string().trim().max(2000).optional().describe("Speaker notes til slidet"),
      }),
    )
    .min(1)
    .max(30)
    .describe("Indholdsslides; titelsliden laves automatisk"),
  theme: z.enum(["light", "dark"]).default("light").describe("Lyse eller mørke indholdsslides (titelsliden er altid mørk)"),
  companyName: z.string().trim().max(100).optional().describe("Firmanavn i titelslide og footer"),
});

type PresentationInput = z.output<typeof generatePresentationSchema>;
type Slide = PresentationInput["slides"][number];
type Table = NonNullable<Slide["table"]>;

// pptxgenjs' typer læses som CommonJS (klassen ligger på .default.default), men runtime loader ES-buildet,
// hvor .default er klassen. Begge tilfælde håndteres, så typer og runtime passer sammen.
type PptxClass = typeof pptxgen.default.default;
const PptxGenJS: PptxClass = ((pptxgen.default as unknown as { default?: PptxClass }).default ?? pptxgen.default) as PptxClass;
type Pptx = InstanceType<PptxClass>;
type PptxSlide = pptxgen.default.Slide;

// --- Design (LAYOUT_WIDE: 13,33 × 7,5 tommer) ---

const ACCENT = "6B9E8A";
const TITLE_BACKGROUND = "1A1A2E";
const FONT = "Arial";
const SLIDE_W = 13.333;
const MARGIN_X = 0.6;
const CONTENT_W = SLIDE_W - 2 * MARGIN_X;
const BODY_TOP = 1.55;
const BODY_BOTTOM = 6.75;
// Højst så mange tabelrækker pr. slide; resten fortsætter på et nyt slide med samme header.
const ROWS_PER_SLIDE = 12;
const DEFAULT_COMPANY = "G&A Consulting";

const THEMES = {
  light: { master: "GA_LIGHT", background: "FFFFFF", heading: "1A1A2E", text: "4A5568", muted: "A0AEC0", border: "E2E8F0", stripe: "F5F7F8", row: "FFFFFF" },
  dark: { master: "GA_DARK", background: "111317", heading: "F3F4F6", text: "CBD5E1", muted: "7C8796", border: "2B313A", stripe: "1A1F26", row: "111317" },
} as const;
type Theme = (typeof THEMES)[keyof typeof THEMES];

function slugify(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/æ/g, "ae").replace(/ø/g, "oe").replace(/å/g, "aa")
    .normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
  return slug || "praesentation";
}

// Tal, beløb og procenter højrestilles, så kolonner er lette at sammenligne.
const isNumeric = (value: string) => /^[-+]?[\d.,\s]+\s?(DKK|kr\.?|%)?$/i.test(value) && /\d/.test(value);

// Kolonnebredder efter indholdets længde (begrænset, så korte kolonner ikke bliver for smalle).
function columnWidths(table: Table): number[] {
  const weights = table.headers.map((header, col) => {
    const longest = Math.max(header.length, ...table.rows.map((row) => (row[col] ?? "").length));
    return Math.min(Math.max(longest, 6), 40);
  });
  const total = weights.reduce((sum, w) => sum + w, 0);
  return weights.map((w) => (w / total) * CONTENT_W);
}

function defineMasters(pptx: Pptx, companyName: string): void {
  for (const theme of Object.values(THEMES)) {
    pptx.defineSlideMaster({
      title: theme.master,
      background: { color: theme.background },
      objects: [
        // Tynd accentlinje i toppen
        { rect: { x: 0, y: 0, w: "100%", h: 0.06, fill: { color: ACCENT } } },
        { text: { text: companyName, options: { x: MARGIN_X, y: 7.0, w: 6, h: 0.3, fontSize: 9, fontFace: FONT, color: theme.muted } } },
      ],
      slideNumber: { x: SLIDE_W - MARGIN_X - 1, y: 7.0, w: 1, h: 0.3, fontSize: 9, fontFace: FONT, color: theme.muted, align: "right" },
    });
  }
}

function addTitleSlide(pptx: Pptx, title: string, byline: string): void {
  const slide = pptx.addSlide();
  slide.background = { color: TITLE_BACKGROUND };
  slide.addShape(pptx.ShapeType.rect, { x: 1, y: 2.35, w: 0.9, h: 0.08, fill: { color: ACCENT }, line: { color: ACCENT } });
  // margin 0, så teksten flugter med accentlinjen.
  slide.addText(title, { x: 1, y: 2.6, w: 11.3, h: 1.5, margin: 0, fontSize: 40, bold: true, color: "FFFFFF", fontFace: FONT, valign: "top", fit: "shrink" });
  slide.addText(byline, { x: 1, y: 4.2, w: 11.3, h: 0.5, margin: 0, fontSize: 16, color: ACCENT, fontFace: FONT });
}

function addHeading(pptx: Pptx, slide: PptxSlide, title: string, theme: Theme): void {
  slide.addText(title, { x: MARGIN_X, y: 0.4, w: CONTENT_W, h: 0.75, margin: 0, fontSize: 26, bold: true, color: theme.heading, fontFace: FONT, valign: "bottom", fit: "shrink" });
  slide.addShape(pptx.ShapeType.rect, { x: MARGIN_X, y: 1.22, w: 0.9, h: 0.05, fill: { color: ACCENT }, line: { color: ACCENT } });
}

function addBullets(slide: PptxSlide, bullets: string[], theme: Theme, y: number, h: number): void {
  slide.addText(
    // Farve og størrelse sættes på hvert afsnit; ellers får punkttegnet standardfarven (sort, usynlig i mørkt tema).
    bullets.map((b) => ({
      text: b,
      options: { bullet: { indent: 20 }, breakLine: true, paraSpaceAfter: 10, fontSize: 18, color: theme.text, fontFace: FONT },
    })),
    { x: MARGIN_X, y, w: CONTENT_W, h, margin: 0, fontSize: 18, color: theme.text, fontFace: FONT, valign: "top", lineSpacingMultiple: 1.15, fit: "shrink" },
  );
}

function addTable(slide: PptxSlide, table: Table, rows: string[][], theme: Theme, y: number): void {
  const columns = table.headers.length;
  const fontSize = rows.length > 8 ? 11 : 13;
  const header = table.headers.map((h) => ({
    text: h,
    options: { bold: true, color: "FFFFFF", fill: { color: ACCENT }, fontSize, fontFace: FONT },
  }));
  const body = rows.map((row, i) =>
    Array.from({ length: columns }, (_, col) => {
      const cell = row[col] ?? "";
      return {
        text: cell,
        options: { fontSize, fontFace: FONT, color: theme.text, fill: { color: i % 2 === 0 ? theme.row : theme.stripe }, align: isNumeric(cell) ? ("right" as const) : ("left" as const) },
      };
    }),
  );
  slide.addTable([header, ...body], {
    x: MARGIN_X,
    y,
    w: CONTENT_W,
    colW: columnWidths(table),
    rowH: fontSize > 11 ? 0.42 : 0.34,
    margin: [0.06, 0.12, 0.06, 0.12],
    valign: "middle",
    border: { type: "solid", pt: 0.5, color: theme.border },
  });
}

// Ét indholdsslide; en lang tabel deles over flere slides med "(fortsat)" i titlen.
function addContentSlides(pptx: Pptx, data: Slide, theme: Theme): number {
  const chunks: string[][][] = [];
  if (data.table) for (let i = 0; i < Math.max(1, data.table.rows.length); i += ROWS_PER_SLIDE) chunks.push(data.table.rows.slice(i, i + ROWS_PER_SLIDE));
  const pages = Math.max(1, chunks.length);

  for (let page = 0; page < pages; page++) {
    const slide = pptx.addSlide({ masterName: theme.master });
    addHeading(pptx, slide, page === 0 ? data.title : `${data.title} (fortsat)`, theme);
    let y = BODY_TOP;
    // Punkterne står kun på første slide; med en tabel under får de kun den plads, de skal bruge.
    if (page === 0 && data.bullets?.length) {
      const h = data.table ? Math.min(0.55 * data.bullets.length + 0.2, 2.4) : BODY_BOTTOM - BODY_TOP;
      addBullets(slide, data.bullets, theme, y, h);
      y += h + 0.15;
    }
    if (data.table) addTable(slide, data.table, chunks[page] ?? [], theme, y);
    if (data.note) slide.addNotes(data.note);
  }
  return pages;
}

// pptxgenjs kan ikke farve punkttegn. Uden farve arver de tekstfarven i PowerPoint, men andre programmer
// (Keynote, Quick Look) tegner dem sorte, så de forsvinder i mørkt tema. De får derfor accentfarven her.
async function colorBullets(buffer: Buffer): Promise<Buffer> {
  const zip = await JSZip.loadAsync(buffer);
  const slides = Object.keys(zip.files).filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name));
  for (const name of slides) {
    const xml = await zip.file(name)!.async("string");
    zip.file(name, xml.replaceAll("<a:buSzPct val=\"100000\"/><a:buChar", `<a:buClr><a:srgbClr val="${ACCENT}"/></a:buClr><a:buSzPct val="100000"/><a:buChar`));
  }
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

export async function buildPresentation({ title, slides, theme, companyName }: PresentationInput, date = new Date()): Promise<{ buffer: Buffer; slideCount: number }> {
  const company = companyName || DEFAULT_COMPANY;
  const pptx = new PptxGenJS();
  pptx.layout = "LAYOUT_WIDE";
  pptx.author = company;
  // pptxgenjs indsætter company uescapet i docProps/app.xml ("G&A" ville gøre filen ugyldig); title og author escapes selv.
  pptx.company = company.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  pptx.title = title;
  defineMasters(pptx, company);

  const dateText = new Intl.DateTimeFormat("da-DK", { dateStyle: "long", timeZone: DEFAULT_TIME_ZONE }).format(date);
  addTitleSlide(pptx, title, `${company} · ${dateText}`);
  let slideCount = 1;
  for (const slide of slides) slideCount += addContentSlides(pptx, slide, THEMES[theme]);

  // stream() giver en Node-buffer; write({ outputType }) ignorerer compression i pptxgenjs 4.0.1.
  const output = (await pptx.stream({ compression: true })) as Buffer;
  return { buffer: await colorBullets(output), slideCount };
}

// --- Gem og returnér ---

async function pruneOld(dir: string): Promise<void> {
  const cutoff = Date.now() - MAX_AGE_MS;
  const names = await readdir(dir).catch(() => [] as string[]);
  await Promise.all(
    names.filter((n) => PRESENTATION_FILE.test(n) || n.endsWith(".html")).map(async (n) => {
      const file = path.join(dir, n);
      if ((await stat(file)).mtimeMs < cutoff) await unlink(file).catch(() => undefined);
    }),
  );
}

export async function generatePresentation(userId: string, input: PresentationInput): Promise<string> {
  const now = new Date();
  const day = new Intl.DateTimeFormat("sv-SE", { timeZone: DEFAULT_TIME_ZONE }).format(now);
  const fileName = `${day}-${slugify(input.title)}-${randomBytes(4).toString("hex")}.pptx`;
  const { buffer, slideCount } = await buildPresentation(input, now);
  const dir = ownerDir(userId);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, fileName), buffer);
  // Oprydning må ikke få værktøjet til at fejle.
  pruneOld(dir).catch((err) => console.error("Kunne ikke rydde gamle præsentationer op:", err));

  return JSON.stringify(
    {
      url: `${SERVER_URL}/presentations/${fileName}`,
      title: input.title,
      slideCount,
      message: `Præsentationen er klar med ${slideCount} slides (inkl. titelslide). Klik for at downloade PowerPoint-filen. Linket kræver, at man er logget ind som dig, og filen gemmes i 30 dage.`,
    },
    null,
    2,
  );
}

export const presentationTools: ConnectorTool[] = [
  defineOpenTool({
    name: "generate_presentation",
    description:
      "Genererer en PowerPoint-præsentation (.pptx) baseret på data fra samtalen. Kan bruges efter en søgning, kundeopsummering eller anden dataindsamling. Returnerer et download-link til filen, som kan åbnes i PowerPoint, Keynote eller Google Slides.",
    schema: generatePresentationSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    run: generatePresentation,
  }),
];

import { randomBytes } from "node:crypto";
import JSZip from "jszip";
import * as pptxgen from "pptxgenjs";
import * as z from "zod/v4";
import { type ConnectorTool, defineOpenTool } from "../../tools/types.js";
import { DEFAULT_TIME_ZONE } from "../../lib/format.js";
import { SERVER_URL } from "../../lib/env.js";
import { getTheme } from "../../db/organizations.js";
import { deletePresentationsBefore, savePresentation } from "../../db/presentations.js";
import { getUserByEmail } from "../../db/users.js";
import { warnOnFailure } from "../../lib/log.js";

// generate_presentation: AI'en beslutter indholdet og sender strukturerede slides; toolet laver kun PowerPoint-filen.
// Filerne gemmes i Supabase Storage (db/presentations.ts) og serveres af api/presentations.ts, som kræver login og kun giver ejeren adgang.

// Gamle præsentationer ryddes op, når brugeren laver en ny.
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

// Filnavnet: dato, slug af titlen og et tilfældigt suffix, så URL'en ikke kan gættes.
export const PRESENTATION_FILE = /^\d{4}-\d{2}-\d{2}-[a-z0-9-]{1,60}-[a-f0-9]{8}\.pptx$/;

const text = (max: number) => z.string().trim().min(1).max(max);

const CHART_TYPES = ["bar", "line", "pie", "doughnut"] as const;
const HEX_COLOR = /^#?[0-9a-f]{6}$/i;

// Graf i Chart.js-lignende format. Webvisningen (artifacts.js) bruger Chart.js, PowerPoint-filen native grafer.
// Farverne kommer altid fra orgens tema (brandFor); modellen kan ikke vælge dem (et "color"-felt fjernes af schemaet).
const chartSchema = z
  .object({
    type: z.enum(CHART_TYPES).describe("bar (søjler, sammenligning), line (udvikling over tid), pie/doughnut (fordeling af en helhed)"),
    labels: z.array(text(60)).min(1).max(24).describe("Kategorier på x-aksen eller cirkelsegmenternes navne, fx årstal"),
    datasets: z
      .array(
        z.object({
          label: text(100).describe("Seriens navn, fx 'Omsætning (mio. DKK)'"),
          data: z.array(z.number().finite()).min(1).max(24).describe("Én værdi pr. label, som rene tal (42.3, ikke '42,3 mio.')"),
        }),
      )
      .min(1)
      .max(6)
      .describe("Dataserier; flere serier giver en sammenligning (kun bar og line)"),
    unit: z.string().trim().max(30).optional().describe("Enhed for værdierne, fx 'mio. DKK' eller '%'"),
  })
  .superRefine((chart, ctx) => {
    chart.datasets.forEach((dataset, i) => {
      if (dataset.data.length !== chart.labels.length) {
        ctx.addIssue({ code: "custom", path: ["datasets", i, "data"], message: `Serien "${dataset.label}" har ${dataset.data.length} værdier, men der er ${chart.labels.length} labels.` });
      }
    });
    if ((chart.type === "pie" || chart.type === "doughnut") && chart.datasets.length > 1) {
      ctx.addIssue({ code: "custom", path: ["datasets"], message: "Pie og doughnut viser én serie; brug bar eller line til at sammenligne flere." });
    }
  });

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
        chart: chartSchema
          .optional()
          .describe("Graf på slidet. Alene fylder den slidet; sammen med bullets står grafen til venstre og punkterne til højre"),
        note: z.string().trim().max(2000).optional().describe("Speaker notes til slidet"),
      })
      .refine((slide) => !(slide.chart && slide.table), { message: "Et slide kan have en graf eller en tabel, ikke begge; del dem på to slides.", path: ["chart"] }),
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
type Chart = NonNullable<Slide["chart"]>;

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
const DEFAULT_COMPANY = "ABSALO";
// Platformens standardfarver, når orgen ikke har et tema (samme regler som artifacts.js og chat.css i webvisningen).
export const CHART_PALETTE = ["6B9E8A", "1E3A2F", "E8DCC8", "4A7A68", "2D5A47", "C4B5A0"];
// Mørke slides: samme farver, men de lyse først; de mørkeste grønne forsvinder ellers mod baggrunden.
const CHART_PALETTE_DARK = ["6B9E8A", "E8DCC8", "4A7A68", "C4B5A0", "2D5A47", "1E3A2F"];
// Grafen fylder 60 % af bredden, når den står sammen med punkter.
const CHART_SHARE = 0.6;
const COLUMN_GAP = 0.4;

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

function defineMasters(pptx: Pptx, companyName: string, brand: Brand): void {
  for (const theme of Object.values(THEMES)) {
    pptx.defineSlideMaster({
      title: theme.master,
      background: { color: theme.background },
      objects: [
        // Tynd accentlinje i toppen
        { rect: { x: 0, y: 0, w: "100%", h: 0.06, fill: { color: brand.line } } },
        { text: { text: companyName, options: { x: MARGIN_X, y: 7.0, w: 6, h: 0.3, fontSize: 9, fontFace: FONT, color: theme.muted } } },
      ],
      slideNumber: { x: SLIDE_W - MARGIN_X - 1, y: 7.0, w: 1, h: 0.3, fontSize: 9, fontFace: FONT, color: theme.muted, align: "right" },
    });
  }
}

function addTitleSlide(pptx: Pptx, title: string, byline: string, brand: Brand): void {
  const slide = pptx.addSlide();
  slide.background = { color: brand.titleBackground };
  slide.addShape(pptx.ShapeType.rect, { x: 1, y: 2.35, w: 0.9, h: 0.08, fill: { color: brand.titleAccent }, line: { color: brand.titleAccent } });
  // margin 0, så teksten flugter med accentlinjen.
  slide.addText(title, { x: 1, y: 2.6, w: 11.3, h: 1.5, margin: 0, fontSize: 40, bold: true, color: "FFFFFF", fontFace: FONT, valign: "top", fit: "shrink" });
  slide.addText(byline, { x: 1, y: 4.2, w: 11.3, h: 0.5, margin: 0, fontSize: 16, color: brand.titleAccent, fontFace: FONT });
}

function addHeading(pptx: Pptx, slide: PptxSlide, title: string, theme: Theme, brand: Brand): void {
  slide.addText(title, { x: MARGIN_X, y: 0.4, w: CONTENT_W, h: 0.75, margin: 0, fontSize: 26, bold: true, color: theme.heading, fontFace: FONT, valign: "bottom", fit: "shrink" });
  slide.addShape(pptx.ShapeType.rect, { x: MARGIN_X, y: 1.22, w: 0.9, h: 0.05, fill: { color: brand.line }, line: { color: brand.line } });
}

function addBullets(slide: PptxSlide, bullets: string[], theme: Theme, y: number, h: number, x = MARGIN_X, w = CONTENT_W): void {
  slide.addText(
    // Farve og størrelse sættes på hvert afsnit; ellers får punkttegnet standardfarven (sort, usynlig i mørkt tema).
    bullets.map((b) => ({
      text: b,
      options: { bullet: { indent: 20 }, breakLine: true, paraSpaceAfter: 10, fontSize: 18, color: theme.text, fontFace: FONT },
    })),
    { x, y, w, h, margin: 0, fontSize: 18, color: theme.text, fontFace: FONT, valign: "top", lineSpacingMultiple: 1.15, fit: "shrink" },
  );
}

function addTable(slide: PptxSlide, table: Table, rows: string[][], theme: Theme, brand: Brand, y: number): void {
  const columns = table.headers.length;
  const fontSize = rows.length > 8 ? 11 : 13;
  const header = table.headers.map((h) => ({
    text: h,
    options: { bold: true, color: "FFFFFF", fill: { color: brand.tableHeader }, fontSize, fontFace: FONT },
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

const hex = (color: string) => color.replace(/^#/, "").toUpperCase();
const validHex = (color: string | undefined) => (color && HEX_COLOR.test(color.trim()) ? hex(color.trim()) : null);

// Blander to hex-farver; t = 0 giver a, t = 1 giver b.
function mix(a: string, b: string, t: number): string {
  const channel = (c: string, i: number) => parseInt(c.slice(i, i + 2), 16);
  return [0, 2, 4]
    .map((i) => Math.round(channel(a, i) + (channel(b, i) - channel(a, i)) * t).toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
}

export interface OrgStyle {
  primaryColor?: string;
  accentColor?: string;
  companyName?: string;
}

// Farverne i en præsentation. Uden tema bruges platformens standard; med tema orgens primær- og accentfarve:
// titelslide i primærfarven med accentfarven på linje og byline, tabeloverskrifter i primærfarven, og
// accentlinjer og punkttegn i den farve, der står tydeligst på indholdsslidene (primær på lyse, accent på mørke).
interface Brand {
  titleBackground: string;
  titleAccent: string;
  line: string;
  tableHeader: string;
  palette: string[];
}

export function brandFor(org: OrgStyle, theme: "light" | "dark" = "light"): Brand {
  const primary = validHex(org.primaryColor);
  const accent = validHex(org.accentColor);
  return {
    titleBackground: primary ?? TITLE_BACKGROUND,
    titleAccent: accent ?? ACCENT,
    line: (theme === "dark" ? accent ?? primary : primary) ?? ACCENT,
    tableHeader: primary ?? ACCENT,
    palette: chartPalette(primary, accent, theme),
  };
}

// Grafernes farver ud fra orgens primær- og accentfarve (samme regel som artifacts.js). Første farve bruges til en
// enkelt serie: primærfarven på lyse slides, accentfarven på mørke. De øvrige er blandinger, så flere serier og
// cirkeldiagrammer kan skelnes. Med kun én af farverne står den forrest i standardpaletten.
export function chartPalette(primary: string | null, accent: string | null, theme: "light" | "dark" = "light"): string[] {
  const base = theme === "dark" ? CHART_PALETTE_DARK : CHART_PALETTE;
  if (!primary || !accent) {
    const first = theme === "dark" ? accent ?? primary : primary ?? accent;
    return first ? [first, ...base.filter((c) => c !== first)].slice(0, base.length) : base;
  }
  return theme === "dark"
    ? [accent, mix(accent, primary, 0.45), mix(primary, "FFFFFF", 0.45), mix(accent, "000000", 0.3), mix(accent, primary, 0.7), mix(primary, "FFFFFF", 0.2)]
    : [primary, mix(primary, accent, 0.5), mix(accent, "000000", 0.35), mix(primary, "FFFFFF", 0.4), accent, mix(primary, accent, 0.25)];
}

// Native PowerPoint-graf (kan redigeres i PowerPoint); farver og typografi som resten af slidet.
function addChart(slide: PptxSlide, chart: Chart, theme: Theme, palette: string[], box: { x: number; y: number; w: number; h: number }): void {
  const round = chart.type === "pie" || chart.type === "doughnut";
  const colors = round ? palette : chart.datasets.map((_, i) => palette[i % palette.length]!);
  const data = chart.datasets.map((d) => ({ name: d.label, labels: chart.labels, values: d.data }));
  // Graftypernes navne er de samme i pptxgenjs.
  slide.addChart(chart.type, data, {
    ...box,
    chartColors: colors,
    showLegend: round || chart.datasets.length > 1,
    legendPos: "b",
    legendFontSize: 12,
    legendFontFace: FONT,
    legendColor: theme.text,
    ...(round
      ? {
          showPercent: true,
          dataLabelColor: "FFFFFF",
          dataLabelFontSize: 12,
          // Tynd kant i slidets baggrundsfarve skiller segmenterne ad.
          dataBorder: { pt: 1.5, color: theme.background },
          holeSize: 55,
        }
      : {
          barDir: "col",
          barGapWidthPct: 60,
          lineSize: 2,
          lineDataSymbolSize: 7,
          catAxisLabelColor: theme.text,
          catAxisLabelFontSize: 12,
          catAxisLabelFontFace: FONT,
          catAxisLineColor: theme.border,
          valAxisLabelColor: theme.muted,
          valAxisLabelFontSize: 11,
          valAxisLabelFontFace: FONT,
          valAxisLineShow: false,
          valGridLine: { color: theme.border, size: 0.5 },
          catGridLine: { style: "none" },
          ...(chart.unit ? { showValAxisTitle: true, valAxisTitle: chart.unit, valAxisTitleColor: theme.muted, valAxisTitleFontSize: 11 } : {}),
        }),
  });
}

// Ét indholdsslide; en lang tabel deles over flere slides med "(fortsat)" i titlen.
function addContentSlides(pptx: Pptx, data: Slide, theme: Theme, brand: Brand): number {
  const chunks: string[][][] = [];
  if (data.table) for (let i = 0; i < Math.max(1, data.table.rows.length); i += ROWS_PER_SLIDE) chunks.push(data.table.rows.slice(i, i + ROWS_PER_SLIDE));
  const pages = Math.max(1, chunks.length);

  for (let page = 0; page < pages; page++) {
    const slide = pptx.addSlide({ masterName: theme.master });
    addHeading(pptx, slide, page === 0 ? data.title : `${data.title} (fortsat)`, theme, brand);
    let y = BODY_TOP;
    // Graf: alene fylder den slidet; med punkter står grafen til venstre (60 %) og punkterne til højre.
    if (data.chart) {
      const h = BODY_BOTTOM - BODY_TOP;
      if (data.bullets?.length) {
        const chartW = CONTENT_W * CHART_SHARE - COLUMN_GAP / 2;
        addChart(slide, data.chart, theme, brand.palette, { x: MARGIN_X, y, w: chartW, h });
        addBullets(slide, data.bullets, theme, y + 0.2, h - 0.2, MARGIN_X + chartW + COLUMN_GAP, CONTENT_W - chartW - COLUMN_GAP);
      } else {
        addChart(slide, data.chart, theme, brand.palette, { x: MARGIN_X, y, w: CONTENT_W, h });
      }
      if (data.note) slide.addNotes(data.note);
      continue;
    }
    // Punkterne står kun på første slide; med en tabel under får de kun den plads, de skal bruge.
    if (page === 0 && data.bullets?.length) {
      const h = data.table ? Math.min(0.55 * data.bullets.length + 0.2, 2.4) : BODY_BOTTOM - BODY_TOP;
      addBullets(slide, data.bullets, theme, y, h);
      y += h + 0.15;
    }
    if (data.table) addTable(slide, data.table, chunks[page] ?? [], theme, brand, y);
    if (data.note) slide.addNotes(data.note);
  }
  return pages;
}

// pptxgenjs kan ikke farve punkttegn. Uden farve arver de tekstfarven i PowerPoint, men andre programmer
// (Keynote, Quick Look) tegner dem sorte, så de forsvinder i mørkt tema. De får derfor accentlinjernes farve her.
async function colorBullets(buffer: Buffer, color: string): Promise<Buffer> {
  const zip = await JSZip.loadAsync(buffer);
  const slides = Object.keys(zip.files).filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name));
  for (const name of slides) {
    const xml = await zip.file(name)!.async("string");
    zip.file(name, xml.replaceAll("<a:buSzPct val=\"100000\"/><a:buChar", `<a:buClr><a:srgbClr val="${color}"/></a:buClr><a:buSzPct val="100000"/><a:buChar`));
  }
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

// Firmanavnet: modellens, ellers orgens fra temaet, ellers platformens.
export async function buildPresentation(
  { title, slides, theme, companyName }: PresentationInput,
  date = new Date(),
  org: OrgStyle = {},
): Promise<{ buffer: Buffer; slideCount: number; company: string }> {
  const company = companyName || org.companyName?.trim() || DEFAULT_COMPANY;
  const brand = brandFor(org, theme);
  const pptx = new PptxGenJS();
  pptx.layout = "LAYOUT_WIDE";
  pptx.author = company;
  // pptxgenjs indsætter company uescapet i docProps/app.xml ("G&A" ville gøre filen ugyldig); title og author escapes selv.
  pptx.company = company.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  pptx.title = title;
  defineMasters(pptx, company, brand);

  const dateText = new Intl.DateTimeFormat("da-DK", { dateStyle: "long", timeZone: DEFAULT_TIME_ZONE }).format(date);
  addTitleSlide(pptx, title, `${company} · ${dateText}`, brand);
  let slideCount = 1;
  for (const slide of slides) slideCount += addContentSlides(pptx, slide, THEMES[theme], brand);

  // stream() giver en Node-buffer; write({ outputType }) ignorerer compression i pptxgenjs 4.0.1.
  const output = (await pptx.stream({ compression: true })) as Buffer;
  return { buffer: await colorBullets(output, brand.line), slideCount, company };
}

// --- Gem og returnér ---

export async function generatePresentation(userId: string, input: PresentationInput): Promise<string> {
  // userId er brugerens email; Storage-stien og ejerskabet bruger users.id og org_id.
  const user = await getUserByEmail(userId);
  if (!user) throw new Error("Brugeren findes ikke, så præsentationen kan ikke gemmes.");

  const now = new Date();
  const day = new Intl.DateTimeFormat("sv-SE", { timeZone: DEFAULT_TIME_ZONE }).format(now);
  const fileName = `${day}-${slugify(input.title)}-${randomBytes(4).toString("hex")}.pptx`;
  // Orgens farver og navn fra temaet; uden tema bruges platformens standard.
  const org: OrgStyle = user.orgId ? await warnOnFailure(getTheme(user.orgId), "Præsentation: organisationens tema kunne ikke hentes; standardfarver bruges", {}) : {};
  const { buffer, slideCount, company } = await buildPresentation(input, now, org);
  await savePresentation({ id: user.id, email: user.email, orgId: user.orgId }, { fileName, title: input.title, slideCount, buffer });
  // Oprydning må ikke få værktøjet til at fejle.
  deletePresentationsBefore(user.id, new Date(now.getTime() - MAX_AGE_MS)).catch((err) => console.error("Kunne ikke rydde gamle præsentationer op:", err));

  return JSON.stringify(
    {
      url: `${SERVER_URL}/presentations/${fileName}`,
      title: input.title,
      companyName: company,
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
    auditAction: "presentation.create",
    description:
      "Genererer en PowerPoint-præsentation (.pptx) baseret på data fra samtalen. Kan bruges efter en søgning, kundeopsummering eller anden dataindsamling. Returnerer et download-link til filen, som kan åbnes i PowerPoint, Keynote eller Google Slides. " +
      "Alle tal skal komme fra tool-svar i samtalen; opfind aldrig tal. Til en sags- eller kundeoversigt: hent først data fra e-conomic eller Dinero (fx customer_summary). " +
      "Du kan inkludere grafer: giv et slide feltet chart med type (bar, line, pie eller doughnut), labels og datasets med data-arrays af rene tal (og evt. unit). Farverne følger organisationens tema automatisk. " +
      "Bar til sammenligning, line til udvikling over tid, pie/doughnut til fordeling af en helhed (én serie). Flere datasets i bar eller line giver en sammenligning. " +
      "Et slide med chart og bullets viser grafen til venstre og punkterne til højre; et slide kan ikke have både chart og table.",
    schema: generatePresentationSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    run: generatePresentation,
  }),
];

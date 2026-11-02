import PDFDocument from "pdfkit";
import { getCustomer, type Customer } from "../db/customers.js";
import { downloadOrgLogo } from "../db/logos.js";
import { getOrganization, getTheme, type OrganizationTheme } from "../db/organizations.js";
import { getProject, type Project } from "../db/projects.js";
import { estimatedLineTotal } from "../db/quote-items.js";
import { getQuoteWithItems, quotedPrice, type QuoteWithItems } from "../db/quotes.js";
import { DEFAULT_TIME_ZONE, formatDKK } from "./format.js";
import { logWarning, warnOnFailure } from "../lib/log.js";

// Tilbud som PDF (A4) til at sende til kunden: header med logo og firmaoplysninger, kunde, sag, linjeposter,
// totaler med moms og en footer med betingelser og firmaets CVR, bank og kontaktinfo.
// Alle opslag filtrerer på orgId; et tilbud fra en anden organisation findes ikke.
// Firmaoplysninger og betingelser kommer fra organisationens tema (sættes under Tema og branding i indstillingerne).

export const VAT_RATE = 0.25;

// Moms og total inkl. moms for et beløb ekskl. moms (dansk moms, 25 %); afrundet til øre.
export function withVat(net: number): { net: number; vat: number; gross: number } {
  const vat = Math.round(net * VAT_RATE * 100) / 100;
  return { net, vat, gross: Math.round((net + vat) * 100) / 100 };
}
const DEFAULT_VALIDITY_DAYS = 30;
const DEFAULT_PAYMENT_TERMS = "Betaling netto 8 dage efter fakturadato.";
const DEFAULT_ACCENT = "#1F3A5F";

const PAGE_MARGIN = 50;
const FOOTER_HEIGHT = 54;
const TEXT = "#1F2933";
const MUTED = "#6B7280";
const RULE = "#D9DEE5";
const STRIPE = "#F5F7FA";

export class QuoteNotFoundError extends Error {
  constructor() {
    super("Tilbuddet findes ikke.");
    this.name = "QuoteNotFoundError";
  }
}

// --- Formatering (dansk) ---

const numberFormat = new Intl.NumberFormat("da-DK", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const hoursFormat = new Intl.NumberFormat("da-DK", { maximumFractionDigits: 2 });
const dateFormat = new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "long", year: "numeric", timeZone: DEFAULT_TIME_ZONE });
const amount = (value: number) => numberFormat.format(value);
const date = (value: Date) => dateFormat.format(value);
// "2026-11-20" (sagens deadline) som dansk dato uden tidszoneforskydning.
const isoDate = (value: string) => date(new Date(`${value}T12:00:00Z`));
const capitalize = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);

// Kort, læsbart tilbudsnummer: de første 8 tegn af id'et og versionen, fx "3F2A9C1B-2".
export function quoteNumber(quote: { id: string; version: number }): string {
  return `${quote.id.slice(0, 8).toUpperCase()}-${quote.version}`;
}

const validColor = (value: string | undefined) => (value && /^#[0-9a-f]{6}$/i.test(value.trim()) ? value.trim() : undefined);

export function validityDays(theme: OrganizationTheme): number {
  const days = Number(theme.quoteValidityDays);
  return Number.isInteger(days) && days > 0 && days <= 365 ? days : DEFAULT_VALIDITY_DAYS;
}

export interface QuotePdfData {
  quote: QuoteWithItems;
  project: Project;
  customer: Customer | null;
  companyName: string;
  theme: OrganizationTheme;
  logo: Buffer | null;
}

// Firmanavnet på tilbud: navnet fra Tema og branding, ellers organisationens navn.
const companyNameOf = (theme: OrganizationTheme, organization: { name: string } | null) => theme.companyName?.trim() || organization?.name || "";

// Afsenderen af et tilbud (til tilbudsmailen): firmanavn og gyldighed, som i PDF'en.
export async function quoteSender(orgId: string): Promise<{ companyName: string; validityDays: number }> {
  const [organization, theme] = await Promise.all([getOrganization(orgId), getTheme(orgId)]);
  return { companyName: companyNameOf(theme, organization), validityDays: validityDays(theme) };
}

async function loadQuotePdfData(quoteId: string, orgId: string): Promise<QuotePdfData | null> {
  const quote = await getQuoteWithItems(orgId, quoteId);
  if (!quote) return null;
  const project = await getProject(orgId, quote.quote.projectId);
  if (!project) return null;
  const [customer, organization, theme] = await Promise.all([
    project.customerId ? getCustomer(orgId, project.customerId) : Promise.resolve(null),
    getOrganization(orgId),
    getTheme(orgId),
  ]);
  // Logoet er pynt: mangler det eller fejler hentningen, laves PDF'en uden.
  const logo = await warnOnFailure(downloadOrgLogo(orgId, theme.logoUrl), "Tilbuds-PDF: logoet kunne ikke hentes, PDF'en laves uden", null);
  return {
    quote,
    project,
    customer,
    companyName: companyNameOf(theme, organization),
    theme,
    logo: logo?.data ?? null,
  };
}

// --- Layout ---

// Eksporteret, så layoutet kan afprøves med egne data; brug ellers buildQuotePdf/generateQuotePdf.
export function renderQuotePdf({ quote: quoteWithItems, project, customer, companyName, theme, logo }: QuotePdfData): Promise<Buffer> {
  const { quote, items, totals } = quoteWithItems;
  const accent = validColor(theme.accentColor) ?? DEFAULT_ACCENT;
  const number = quoteNumber(quote);
  // Datoen er afsendelsesdatoen; et tilbud, der ikke er markeret som sendt, dateres i dag.
  const issued = quote.sentAt ? new Date(quote.sentAt) : new Date();
  const validDays = validityDays(theme);
  const validUntil = new Date(issued.getTime() + validDays * 86_400_000);

  const doc = new PDFDocument({
    size: "A4",
    margins: { top: PAGE_MARGIN, bottom: PAGE_MARGIN + FOOTER_HEIGHT, left: PAGE_MARGIN, right: PAGE_MARGIN },
    bufferPages: true,
    info: { Title: `Tilbud ${number}`, Author: companyName, Subject: project.title },
  });
  const chunks: Buffer[] = [];
  doc.on("data", (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });

  const left = PAGE_MARGIN;
  const width = doc.page.width - 2 * PAGE_MARGIN;
  const right = left + width;
  const bottom = () => doc.page.height - doc.page.margins.bottom;

  // Header: logo til venstre, firmanavn og adresse til højre.
  const headerTop = doc.y;
  let logoBottom = headerTop;
  if (logo) {
    try {
      doc.image(logo, left, headerTop, { fit: [160, 60] });
      logoBottom = headerTop + 60;
    } catch (err) {
      // Et logo, pdfkit ikke kan læse, udelades.
      logWarning("Tilbuds-PDF: logoet kunne ikke indsættes", err);
    }
  }
  const companyLines = [theme.companyAddress?.trim(), theme.companyCvr?.trim() ? `CVR ${theme.companyCvr.trim()}` : undefined].filter(Boolean) as string[];
  doc.font("Helvetica-Bold").fontSize(12).fillColor(TEXT).text(companyName, left + width / 2, headerTop, { width: width / 2, align: "right" });
  doc.font("Helvetica").fontSize(9).fillColor(MUTED);
  for (const line of companyLines) doc.text(line, { width: width / 2, align: "right" });
  doc.y = Math.max(doc.y, logoBottom) + 24;

  // Titel, nummer og dato.
  doc.font("Helvetica-Bold").fontSize(26).fillColor(accent).text("TILBUD", left, doc.y);
  doc.moveDown(0.2);
  doc.font("Helvetica").fontSize(10).fillColor(MUTED).text(`Tilbudsnr. ${number}   ·   Dato ${date(issued)}   ·   Gyldigt til ${date(validUntil)}`, left);
  doc.moveDown(0.8);
  doc.moveTo(left, doc.y).lineTo(right, doc.y).lineWidth(1.5).strokeColor(accent).stroke();
  doc.moveDown(1);

  // Kunde og sag side om side.
  const blockTop = doc.y;
  const blockWidth = width / 2 - 12;
  const block = (title: string, x: number, lines: [string, string | null | undefined][]) => {
    doc.font("Helvetica-Bold").fontSize(9).fillColor(accent).text(title.toUpperCase(), x, blockTop, { width: blockWidth, characterSpacing: 0.6 });
    doc.moveDown(0.4);
    for (const [label, value] of lines) {
      if (!value) continue;
      const y = doc.y;
      doc.font("Helvetica").fontSize(9).fillColor(MUTED).text(label, x, y, { width: 50 });
      doc.font("Helvetica").fontSize(10).fillColor(TEXT).text(value, x + 54, y, { width: blockWidth - 54 });
      doc.moveDown(0.25);
    }
    return doc.y;
  };
  const customerBottom = block("Kunde", left, customer
    ? [["Navn", customer.name], ["Kontakt", customer.contactPerson], ["Adresse", customer.address], ["Email", customer.email], ["Telefon", customer.phone]]
    : [["Navn", "Ikke angivet"]]);
  const projectBottom = block("Sag", left + width / 2 + 12, [
    ["Sag", project.title],
    ["Adresse", project.address],
    ["Type", project.type ? capitalize(project.type) : null],
    ["Areal", project.squareMeters ? `${hoursFormat.format(project.squareMeters)} m²` : null],
    ["Deadline", project.deadline ? isoDate(project.deadline) : null],
  ]);
  doc.y = Math.max(customerBottom, projectBottom) + 18;

  // Linjeposttabel.
  const columns = [
    { title: "Nr.", width: 26, align: "left" as const },
    { title: "Beskrivelse", width: 165, align: "left" as const },
    { title: "Fag", width: 62, align: "left" as const },
    { title: "Timer", width: 44, align: "right" as const },
    { title: "Timepris", width: 60, align: "right" as const },
    { title: "Materialer", width: 66, align: "right" as const },
    { title: "Subtotal", width: width - 26 - 165 - 62 - 44 - 60 - 66, align: "right" as const },
  ];
  const cellPad = 5;
  const tableHeader = () => {
    const y = doc.y;
    doc.rect(left, y, width, 20).fill(accent);
    let x = left;
    doc.font("Helvetica-Bold").fontSize(8.5).fillColor("#FFFFFF");
    for (const col of columns) {
      doc.text(col.title, x + cellPad, y + 6, { width: col.width - 2 * cellPad, align: col.align, lineBreak: false });
      x += col.width;
    }
    doc.y = y + 20;
  };
  tableHeader();
  items.forEach((item, i) => {
    const cells = [
      String(i + 1),
      item.description,
      item.trade ? capitalize(item.trade) : "",
      item.estimatedHours !== null ? hoursFormat.format(item.estimatedHours) : "",
      item.hourlyRate !== null ? amount(item.hourlyRate) : "",
      item.estimatedMaterials ? amount(item.estimatedMaterials) : "",
      amount(estimatedLineTotal(item)),
    ];
    doc.font("Helvetica").fontSize(9);
    const height = Math.max(...cells.map((cell, c) => doc.heightOfString(cell || " ", { width: columns[c]!.width - 2 * cellPad }))) + 2 * cellPad + 2;
    if (doc.y + height > bottom()) {
      doc.addPage();
      tableHeader();
    }
    const y = doc.y;
    if (i % 2 === 1) doc.rect(left, y, width, height).fill(STRIPE);
    let x = left;
    doc.fillColor(TEXT);
    cells.forEach((cell, c) => {
      doc.text(cell, x + cellPad, y + cellPad + 1, { width: columns[c]!.width - 2 * cellPad, align: columns[c]!.align });
      x += columns[c]!.width;
    });
    doc.moveTo(left, y + height).lineTo(right, y + height).lineWidth(0.5).strokeColor(RULE).stroke();
    doc.y = y + height;
  });
  if (!items.length) doc.font("Helvetica-Oblique").fontSize(9).fillColor(MUTED).text("Tilbuddet har ingen linjeposter.", left + cellPad, doc.y + 8);

  // Totaler, højrestillet. Totalen er tilbuddets total_amount, så importerede tilbud viser den pris, kunden betalte.
  const net = quotedPrice(quoteWithItems);
  const { vat } = withVat(net);
  const totalRows: [string, string, boolean][] = [
    ["Timer i alt", `${hoursFormat.format(totals.estimatedHours)} t`, false],
    ["Materialer i alt", formatDKK(totals.estimatedMaterials), false],
    ["Total ekskl. moms", formatDKK(net), false],
    [`Moms (${VAT_RATE * 100} %)`, formatDKK(vat), false],
    ["Total inkl. moms", formatDKK(net + vat), true],
  ];
  const totalsWidth = 240;
  const totalsLeft = right - totalsWidth;
  if (doc.y + 18 + totalRows.length * 20 > bottom()) doc.addPage();
  doc.y += 14;
  for (const [label, value, strong] of totalRows) {
    const y = doc.y;
    if (strong) {
      doc.moveTo(totalsLeft, y - 3).lineTo(right, y - 3).lineWidth(1.2).strokeColor(accent).stroke();
      doc.font("Helvetica-Bold").fontSize(11).fillColor(accent);
    } else {
      doc.font("Helvetica").fontSize(9.5).fillColor(TEXT);
    }
    doc.text(label, totalsLeft, y + (strong ? 3 : 0), { width: 120 });
    doc.text(value, totalsLeft + 120, y + (strong ? 3 : 0), { width: totalsWidth - 120, align: "right" });
    doc.y = y + (strong ? 22 : 17);
  }

  // Bemærkninger og betingelser.
  const terms = [
    `Tilbuddet er gyldigt i ${validDays} dage fra ${date(issued)}.`,
    theme.quotePaymentTerms?.trim() || DEFAULT_PAYMENT_TERMS,
    "Alle beløb er i danske kroner (DKK).",
  ];
  const section = (title: string, body: string) => {
    doc.font("Helvetica").fontSize(9.5);
    if (doc.y + 30 + doc.heightOfString(body, { width }) > bottom()) doc.addPage();
    doc.moveDown(1.2);
    doc.font("Helvetica-Bold").fontSize(9).fillColor(accent).text(title.toUpperCase(), left, doc.y, { characterSpacing: 0.6 });
    doc.moveDown(0.3);
    doc.font("Helvetica").fontSize(9.5).fillColor(TEXT).text(body, left, doc.y, { width });
  };
  if (quote.notes?.trim()) section("Bemærkninger", quote.notes.trim());
  section("Betingelser", terms.join("\n"));

  // Footer på hver side: firmaoplysninger og sidetal.
  const contact = [
    companyName,
    theme.companyAddress?.trim(),
    theme.companyCvr?.trim() ? `CVR ${theme.companyCvr.trim()}` : undefined,
    theme.companyEmail?.trim(),
    theme.companyPhone?.trim() ? `Tlf. ${theme.companyPhone.trim()}` : undefined,
  ].filter(Boolean).join("   ·   ");
  const bank = theme.companyBank?.trim() ? `Bank: ${theme.companyBank.trim()}` : "";
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    // Footeren står i den nederste margen; uden at nulstille den laver pdfkit en ny side.
    const savedBottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;
    const y = doc.page.height - PAGE_MARGIN - FOOTER_HEIGHT + 16;
    doc.moveTo(left, y).lineTo(right, y).lineWidth(0.5).strokeColor(RULE).stroke();
    doc.font("Helvetica").fontSize(8).fillColor(MUTED);
    doc.text(contact, left, y + 8, { width, align: "center" });
    if (bank) doc.text(bank, left, doc.y + 2, { width, align: "center" });
    doc.text(`Tilbud ${number}   ·   Side ${i - range.start + 1} af ${range.count}`, left, doc.page.height - PAGE_MARGIN, { width, align: "center", lineBreak: false });
    doc.page.margins.bottom = savedBottom;
  }

  doc.end();
  return done;
}

// PDF'en med filnavn og tilbudsnummer, eller null hvis tilbuddet (eller dets sag) ikke findes i organisationen.
export async function buildQuotePdf(quoteId: string, orgId: string): Promise<{ buffer: Buffer; number: string; fileName: string } | null> {
  const data = await loadQuotePdfData(quoteId, orgId);
  if (!data) return null;
  const number = quoteNumber(data.quote.quote);
  return { buffer: await renderQuotePdf(data), number, fileName: `tilbud-${number}.pdf` };
}

// Kaster QuoteNotFoundError, hvis tilbuddet ikke tilhører organisationen.
export async function generateQuotePdf(quoteId: string, orgId: string): Promise<Buffer> {
  const pdf = await buildQuotePdf(quoteId, orgId);
  if (!pdf) throw new QuoteNotFoundError();
  return pdf.buffer;
}

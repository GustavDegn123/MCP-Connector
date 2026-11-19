import { readFile } from "node:fs/promises";
import * as z from "zod/v4";
import type { ConnectorTool, ToolSpec } from "../../tools/types.js";
import { resolveOrg } from "../../db/users.js";
import { createCustomer, getCustomer, getCustomers } from "../../db/customers.js";
import { createProject, getProject, getProjects, normalizeProjectType, PROJECT_STATUSES, type Project, updateProject } from "../../db/projects.js";
import {
  createQuote,
  deleteQuote,
  getQuote,
  getQuotes,
  getQuoteWithItems,
  QUOTE_STATUSES,
  quotedPrice,
  type QuoteWithItems,
  updateQuoteStatus,
} from "../../db/quotes.js";
import {
  actualLineTotal,
  createQuoteItems,
  deleteQuoteItem,
  estimatedLineTotal,
  getQuoteItem,
  getQuoteItems,
  LAST_QUOTE_ITEM_ERROR,
  type QuoteItem,
  updateQuoteItem,
  updateQuoteItemFields,
} from "../../db/quote-items.js";
import { importContext, importProjects } from "../../db/project-import.js";
import { getProjectTypeStats } from "../../db/project-stats.js";
import { externalSyncText, syncProjectToExternalSystem } from "../../jobs/sync-external.js";
import { calculateEstimate, findSimilarProjects } from "../../db/project-estimates.js";
import { listPricingRules, type PricingRule, PricingRuleError, setPricingRule } from "../../db/pricing-rules.js";
import { manualPriceSource, type PriceSource, PriceSourceError, priceSourceInputSchema, resolvePriceSource } from "../../db/price-sources.js";
import {
  autoLinkInvoices,
  getInvoiceWithCustomer,
  getUnbilledProjects,
  getUnlinkedInvoices,
  type InvoiceWithCustomer,
  linkInvoiceToProject,
  planAutoLinks,
} from "../../db/project-invoices.js";
import { getUpload } from "../files/analysis.js";
import { buildImportPreview, IMPORT_FIELDS, type ImportPreview, mappingText, readImportSheet } from "./import.js";
import { SERVER_URL } from "../../lib/env.js";
import { formatDKK } from "../../lib/format.js";
import { buildQuotePdf, withVat } from "../../lib/quote-pdf.js";
import { warnOnFailure } from "../../lib/log.js";

// Sager, kunder og tilbud i platformens egen database (customers, projects, quotes, quote_items).
// Alle data hører til brugerens organisation; db-laget filtrerer på org_id. Alle beløb i DKK, alle tidsmål i timer.

const id = (what: string) => z.uuid().describe(`${what}s id`);
const text = (max: number) => z.string().trim().min(1).max(max);
const hours = z.number().min(0).max(100_000);
const dkk = z.number().min(0).max(1_000_000_000);

export const listProjectsSchema = z.object({
  status: z.enum(PROJECT_STATUSES).optional().describe("Kun sager med denne status"),
  customerId: id("Kunde").optional().describe("Kun sager for denne kunde"),
  type: text(100).optional().describe("Kun sager af denne projekttype, fx 'fraflytning' eller 'badeværelse'"),
});

export const getProjectSchema = z.object({ projectId: id("Sag") });

export const createProjectSchema = z.object({
  title: text(200).describe("Sagens titel, fx 'Fraflytning, Vestergade 12, 2. th.'"),
  address: text(300).optional().describe("Adressen, hvor arbejdet udføres"),
  type: text(100).optional().describe("Projekttype, fx 'fraflytning', 'badeværelse' eller 'tag'; bruges til statistik på tværs af sager"),
  squareMeters: z.number().positive().max(1_000_000).optional().describe("Areal i m²"),
  customerId: id("Kunde").optional().describe("Kunden fra list_project_customers eller create_project_customer"),
  deadline: z.iso.date().optional().describe("Deadline som YYYY-MM-DD"),
  notes: text(5000).optional().describe("Noter til sagen"),
});

export const updateProjectSchema = z.object({
  projectId: id("Sag"),
  status: z.enum(PROJECT_STATUSES).optional().describe("Ny status; 'afsluttet' gør sagen til en del af statistikken"),
  notes: z.string().trim().max(5000).optional().describe("Nye noter (erstatter de eksisterende; tom streng rydder dem)"),
  deadline: z.iso.date().nullable().optional().describe("Ny deadline som YYYY-MM-DD, eller null for at fjerne den"),
});

export const listProjectCustomersSchema = z.object({
  search: text(200).optional().describe("Søg i kundenavn eller kontaktperson (delvist match)"),
});

export const createProjectCustomerSchema = z.object({
  name: text(200).describe("Kundens navn (firma eller privatperson)"),
  contactPerson: text(200).optional().describe("Kontaktperson"),
  email: z.email().max(320).optional().describe("Email"),
  phone: text(50).optional().describe("Telefonnummer"),
  address: text(300).optional().describe("Adresse"),
  notes: text(5000).optional().describe("Noter om kunden"),
});

export const createQuoteSchema = z.object({
  projectId: id("Sag"),
  items: z
    .array(
      z.object({
        description: text(1000).describe("Linjepostens tekst, fx 'Maling af vægge og lofter'"),
        trade: text(100).optional().describe("Fag, fx 'maler', 'tømrer', 'VVS' eller 'el'"),
        estimatedHours: hours.describe("Estimerede timer"),
        hourlyRate: dkk.describe("Timepris i DKK"),
        estimatedMaterials: dkk.default(0).describe("Estimerede materialer i DKK"),
        priceSource: priceSourceInputSchema,
      }),
    )
    .min(1)
    .max(100)
    .describe("Tilbuddets linjeposter, hver med sit prisgrundlag (priceSource)"),
  notes: text(5000).optional().describe("Noter til tilbuddet, fx forbehold"),
});

export const getQuoteSchema = z.object({ quoteId: id("Tilbud") });

export const compareQuoteToActualsSchema = z.object({ quoteId: id("Tilbud") });

export const generateQuotePdfSchema = z.object({ quoteId: id("Tilbud") });

export const recordActualsSchema = z
  .object({
    quoteItemId: id("Linjepost").describe("Linjepostens id fra get_quote eller get_project"),
    actualHours: hours.optional().describe("Faktiske timer brugt på linjeposten i alt (erstatter tidligere registrering)"),
    actualMaterials: dkk.optional().describe("Faktiske materialer i DKK i alt (erstatter tidligere registrering)"),
  })
  .refine((input) => input.actualHours !== undefined || input.actualMaterials !== undefined, { message: "Angiv actualHours, actualMaterials eller begge." });

const mappingField = z
  .partialRecord(z.enum(IMPORT_FIELDS), z.string().trim().max(200).nullable())
  .optional()
  .describe(
    "Rettelser til den automatiske kolonnemapping: felt → kolonnebogstav ('D') eller overskrift ('Materialer'); null fjerner et felt. " +
      `Felter: ${IMPORT_FIELDS.join(", ")}. Fx {"materials":"D"} når brugeren siger, at kolonne D er materialer.`,
  );

export const previewImportSchema = z.object({
  fileId: z.string().min(1).max(100).describe("fileId for Excel- eller CSV-filen, brugeren har uploadet i chatten"),
  mapping: mappingField,
});

export const confirmImportSchema = z.object({
  fileId: z.string().min(1).max(100).describe("Samme fileId som i preview_import"),
  mapping: mappingField.describe("Samme mapping-rettelser som i det preview, brugeren godkendte"),
});

export const getProjectTypeStatsSchema = z.object({
  type: text(100).describe("Projekttypen, fx 'fraflytning'"),
});

export const updateQuoteStatusSchema = z.object({
  quoteId: id("Tilbud"),
  status: z.enum(QUOTE_STATUSES).describe("Ny status: 'sendt' stempler afsendelsesdatoen, 'accepteret' stempler accepten"),
});

export const updateQuoteItemSchema = z
  .object({
    quoteItemId: id("Linjepost").describe("Linjepostens id fra get_quote eller get_project"),
    description: text(1000).optional().describe("Ny tekst til linjeposten"),
    trade: z.string().trim().max(100).optional().describe("Nyt fag, fx 'maler'; tom streng fjerner faget"),
    estimatedHours: hours.optional().describe("Nye estimerede timer"),
    hourlyRate: dkk.optional().describe("Ny timepris i DKK"),
    estimatedMaterials: dkk.optional().describe("Nye estimerede materialer i DKK"),
    fixedPrice: dkk.nullable().optional().describe("Fast pris for hele linjen i DKK ekskl. moms (fx en samlet pris fra en kundehenvendelse); lægges til timer og materialer. null fjerner den"),
    priceSource: priceSourceInputSchema
      .optional()
      .describe("Nyt prisgrundlag, når du ændrer prisen ud fra en prisregel, tidligere sager eller et skøn. Udelades det, mens prisen ændres, registreres prisen som manuel (sat af brugeren)"),
  })
  .refine((input) => ["description", "trade", "estimatedHours", "hourlyRate", "estimatedMaterials", "fixedPrice"].some((field) => input[field as keyof typeof input] !== undefined), {
    message: "Angiv mindst ét felt at ændre.",
  });

export const deleteQuoteItemSchema = z.object({
  quoteItemId: id("Linjepost").describe("Linjepostens id fra get_quote eller get_project"),
});

export const getUnbilledWorkSchema = z.object({});

export const linkInvoiceToProjectSchema = z.object({
  projectId: id("Sag"),
  invoiceId: id("Faktura").describe("Fakturaens id fra unlinkedInvoices i get_unbilled_work (ikke fakturanummeret)"),
});

export const autoLinkInvoicesSchema = z.object({});

export const findSimilarProjectsSchema = z.object({
  project_type: text(100).describe("Projekttypen, fx 'tagudskiftning' eller 'tag'; matcher lignende typer som 'tagarbejde' og 'nyt tag'"),
  area_m2: z.number().positive().max(1_000_000).optional().describe("Areal i m²; sager med areal tættest på vises først"),
  max_results: z.number().int().min(1).max(25).default(5).describe("Højst så mange sager (standard 5)"),
});

export const calculateEstimateSchema = z.object({
  project_type: text(100).describe("Projekttypen, fx 'badeværelse' eller 'malerarbejde'"),
  area_m2: z.number().positive().max(1_000_000).describe("Areal i m²"),
  modifiers: z
    .array(z.string().trim().min(1).max(50))
    .max(10)
    .optional()
    .describe("Tillæg: 'asbest' (+15 %, sanering og bortskaffelse), 'stillads' (+10 %), 'lang_kørsel' (+5 %, over 30 km). Andre ignoreres"),
});

const share = z.number().min(0).max(1);

export const managePricingRulesSchema = z
  .object({
    action: z.enum(["list", "set"]).describe("'list' viser alle prisregler; 'set' opretter eller opdaterer reglen for project_type"),
    project_type: text(100).optional().describe("Projekttypen reglen gælder for (påkrævet ved 'set'), fx 'malerarbejde'"),
    default_price_per_unit: dkk.optional().describe("Standardpris i DKK ekskl. moms pr. m²"),
    min_price_per_unit: dkk.optional().describe("Laveste pris pr. m² i DKK"),
    max_price_per_unit: dkk.optional().describe("Højeste pris pr. m² i DKK"),
    material_pct: share.optional().describe("Materialeandel som brøk, fx 0.40 for 40 %"),
    labor_pct: share.optional().describe("Arbejdslønsandel som brøk, fx 0.50 for 50 %"),
    margin_pct: share.optional().describe("Dækningsbidrag som brøk, fx 0.10 for 10 %. De tre andele skal tilsammen give 1"),
    notes: z.string().trim().max(2000).optional().describe("Noter til reglen, fx hvad prisen dækker"),
  })
  .refine((input) => input.action !== "set" || input.project_type, { message: "project_type er påkrævet ved action 'set'.", path: ["project_type"] });

function json(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

const round = (value: number, decimals = 2) => Math.round(value * 10 ** decimals) / 10 ** decimals;

// Afvigelse i procent af estimatet; null uden faktisk tal eller med estimat på 0.
export function deviation(estimated: number, actual: number | null) {
  if (actual === null) return { estimated: round(estimated), actual: null, difference: null, deviationPct: null };
  return {
    estimated: round(estimated),
    actual: round(actual),
    difference: round(actual - estimated),
    deviationPct: estimated > 0 ? round(((actual - estimated) / estimated) * 100, 1) : null,
  };
}

function projectJson(project: Project) {
  return {
    id: project.id,
    title: project.title,
    status: project.status,
    type: project.type,
    address: project.address,
    squareMeters: project.squareMeters,
    customerId: project.customerId,
    deadline: project.deadline,
    notes: project.notes,
    createdAt: project.createdAt,
    completedAt: project.completedAt,
  };
}

function itemJson(item: QuoteItem) {
  return {
    id: item.id,
    description: item.description,
    trade: item.trade,
    estimatedHours: item.estimatedHours,
    hourlyRate: item.hourlyRate,
    estimatedMaterials: item.estimatedMaterials,
    fixedPrice: item.fixedPrice ?? undefined,
    lineTotal: round(estimatedLineTotal(item)),
    actualHours: item.actualHours,
    actualMaterials: item.actualMaterials,
    priceSource: item.priceSource ?? undefined,
  };
}

function quoteJson({ quote, items, totals }: QuoteWithItems) {
  return {
    id: quote.id,
    projectId: quote.projectId,
    version: quote.version,
    status: quote.status,
    sentAt: quote.sentAt,
    acceptedAt: quote.acceptedAt,
    notes: quote.notes,
    createdAt: quote.createdAt,
    currency: "DKK",
    items: items.map(itemJson),
    totals: {
      estimatedHours: round(totals.estimatedHours),
      labor: round(totals.estimatedLabor),
      materials: round(totals.estimatedMaterials),
      total: round(totals.estimatedTotal),
      quotedPrice: quote.totalAmount === null ? round(totals.estimatedTotal) : round(quote.totalAmount),
    },
  };
}

async function listProjects(orgId: string, { status, customerId, type }: z.output<typeof listProjectsSchema>): Promise<string> {
  const projects = await getProjects(orgId, { status, customerId, type });
  return json({ count: projects.length, projects: projects.map(projectJson) });
}

async function getProjectDetails(orgId: string, { projectId }: z.output<typeof getProjectSchema>): Promise<string> {
  const project = await getProject(orgId, projectId);
  if (!project) throw new Error("Sagen findes ikke.");
  const [customer, quotes] = await Promise.all([
    project.customerId ? getCustomer(orgId, project.customerId) : Promise.resolve(null),
    getQuotes(orgId, { projectId }),
  ]);
  const withItems = (await Promise.all(quotes.map((q) => getQuoteWithItems(orgId, q.id)))).filter((q): q is QuoteWithItems => q !== null);
  return json({
    ...projectJson(project),
    customer: customer ? { id: customer.id, name: customer.name, contactPerson: customer.contactPerson, email: customer.email, phone: customer.phone } : null,
    quotes: withItems.map(quoteJson),
  });
}

async function createProjectTool(orgId: string, input: z.output<typeof createProjectSchema>): Promise<string> {
  const project = await createProject(orgId, input);
  return json({ created: true, project: projectJson(project) });
}

async function updateProjectTool(orgId: string, { projectId, status, notes, deadline }: z.output<typeof updateProjectSchema>): Promise<string> {
  if (status === undefined && notes === undefined && deadline === undefined) throw new Error("Angiv mindst én af status, notes eller deadline.");
  const project = await updateProject(orgId, projectId, { status, notes: notes === "" ? null : notes, deadline });
  if (!project) throw new Error("Sagen findes ikke.");
  return json({ updated: true, project: projectJson(project) });
}

async function listProjectCustomers(orgId: string, { search }: z.output<typeof listProjectCustomersSchema>): Promise<string> {
  const customers = await getCustomers(orgId, { search });
  return json({
    count: customers.length,
    customers: customers.map((c) => ({ id: c.id, name: c.name, contactPerson: c.contactPerson, email: c.email, phone: c.phone, address: c.address })),
  });
}

async function createProjectCustomer(orgId: string, input: z.output<typeof createProjectCustomerSchema>): Promise<string> {
  const customer = await createCustomer(orgId, input);
  return json({ created: true, customer: { id: customer.id, name: customer.name, contactPerson: customer.contactPerson, email: customer.email, phone: customer.phone, address: customer.address } });
}

// Prisgrundlaget for hver linje slås op, før noget oprettes: en reference til en prisregel eller sag, der ikke findes,
// går tilbage til AI'en som svar i stedet for at blive gemt.
async function resolveItemSources<T extends { priceSource: z.output<typeof priceSourceInputSchema> }>(orgId: string, items: T[]) {
  return Promise.all(items.map(async (item) => ({ ...item, priceSource: await resolvePriceSource(orgId, item.priceSource) })));
}

// Tilbud og linjer oprettes i to trin; fejler linjerne, slettes tilbuddet igen, så der ikke ligger et tomt tilbud.
async function createQuoteTool({ orgId, userId }: OrgUser, { projectId, items: input, notes }: z.output<typeof createQuoteSchema>): Promise<string> {
  let items: (Omit<(typeof input)[number], "priceSource"> & { priceSource: PriceSource })[];
  try {
    items = await resolveItemSources(orgId, input);
  } catch (err) {
    if (err instanceof PriceSourceError) return `Tilbuddet blev ikke oprettet: ${err.message}`;
    throw err;
  }
  const quote = await createQuote(orgId, { projectId, notes, createdBy: userId });
  try {
    await createQuoteItems(orgId, quote.id, items);
  } catch (err) {
    await deleteQuote(orgId, quote.id).catch((cleanupErr) => console.error("Kunne ikke rydde op efter fejlet tilbud:", cleanupErr));
    throw err;
  }
  const created = await getQuoteWithItems(orgId, quote.id);
  if (!created) throw new Error("Tilbuddet blev oprettet, men kunne ikke hentes.");
  return json({ created: true, quote: quoteJson(created) });
}

async function getQuoteTool(orgId: string, { quoteId }: z.output<typeof getQuoteSchema>): Promise<string> {
  const quote = await getQuoteWithItems(orgId, quoteId);
  if (!quote) throw new Error("Tilbuddet findes ikke.");
  return json(quoteJson(quote));
}

// Pr. linjepost og samlet: timer, materialer og kostpris (timer × tilbuddets timepris + materialer).
// Totalerne tæller kun linjer med faktiske tal, så en halvt registreret sag ikke ser ud til at ligge under budget.
async function compareQuoteToActuals(orgId: string, { quoteId }: z.output<typeof compareQuoteToActualsSchema>): Promise<string> {
  const result = await getQuoteWithItems(orgId, quoteId);
  if (!result) throw new Error("Tilbuddet findes ikke.");
  const { quote, items } = result;

  const withActuals = items.filter((item) => actualLineTotal(item) !== null);
  const sum = (list: QuoteItem[], pick: (item: QuoteItem) => number) => list.reduce((total, item) => total + pick(item), 0);

  return json({
    quoteId: quote.id,
    projectId: quote.projectId,
    version: quote.version,
    currency: "DKK",
    items: items.map((item) => {
      const hasActuals = actualLineTotal(item) !== null;
      return {
        id: item.id,
        description: item.description,
        trade: item.trade,
        hours: deviation(item.estimatedHours ?? 0, hasActuals ? (item.actualHours ?? 0) : null),
        materials: deviation(item.estimatedMaterials ?? 0, hasActuals ? (item.actualMaterials ?? 0) : null),
        cost: deviation(estimatedLineTotal(item), actualLineTotal(item)),
      };
    }),
    total: withActuals.length
      ? {
          basedOnItems: withActuals.length,
          hours: deviation(sum(withActuals, (i) => i.estimatedHours ?? 0), sum(withActuals, (i) => i.actualHours ?? 0)),
          materials: deviation(sum(withActuals, (i) => i.estimatedMaterials ?? 0), sum(withActuals, (i) => i.actualMaterials ?? 0)),
          cost: deviation(sum(withActuals, estimatedLineTotal), sum(withActuals, (i) => actualLineTotal(i) ?? 0)),
        }
      : null,
    itemsWithoutActuals: items.length - withActuals.length,
    ...(withActuals.length ? {} : { note: "Der er endnu ikke registreret faktiske timer eller materialer på tilbuddets linjeposter." }),
  });
}

// Linjeposten findes kun, hvis dens tilbud tilhører organisationen (updateQuoteItem tjekker via quotes.org_id).
async function recordActuals(orgId: string, { quoteItemId, actualHours, actualMaterials }: z.output<typeof recordActualsSchema>): Promise<string> {
  const item = await updateQuoteItem(orgId, quoteItemId, { actualHours, actualMaterials });
  if (!item) throw new Error("Linjeposten findes ikke.");
  return json({
    updated: true,
    currency: "DKK",
    item: itemJson(item),
    hours: deviation(item.estimatedHours ?? 0, item.actualHours),
    materials: deviation(item.estimatedMaterials ?? 0, item.actualMaterials),
    cost: deviation(estimatedLineTotal(item), actualLineTotal(item)),
  });
}

// PDF'en laves her for at sikre, at tilbuddet findes i orgen og kan renderes; linket henter en frisk PDF (api/quotes.ts),
// så den altid svarer til tilbuddets aktuelle indhold. Linket kræver, at brugeren er logget ind i web-appen.
async function generateQuotePdfTool(orgId: string, { quoteId }: z.output<typeof generateQuotePdfSchema>): Promise<string> {
  const pdf = await buildQuotePdf(quoteId, orgId);
  if (!pdf) throw new Error("Tilbuddet findes ikke.");
  // Samme total som PDF'en: tilbuddets total_amount (for importerede tilbud den pris, kunden betalte).
  const quote = await getQuoteWithItems(orgId, quoteId);
  const net = quote ? quotedPrice(quote) : 0;
  // Filnavnet sendes ikke med: modellen har brugt det som link. markdownLink er det færdige link, der skal gengives uændret.
  const downloadUrl = `${SERVER_URL}/api/quotes/${quoteId}/pdf`;
  return json({
    generated: true,
    quoteNumber: pdf.number,
    downloadUrl,
    markdownLink: `[Download tilbud ${pdf.number} (PDF)](${downloadUrl})`,
    totalExclVat: formatDKK(net),
    totalInclVat: formatDKK(withVat(net).gross),
    note:
      "Giv brugeren markdownLink præcis som det står; byg aldrig selv et link. " +
      "Mangler firmaoplysninger (adresse, CVR, bank) i PDF'en, kan de tilføjes under Indstillinger → Tema og branding.",
  });
}

// Accepteres tilbuddet, oprettes sagen også i brugerens sagssystem (Ordrestyring), hvis det er forbundet (jobs/sync-external.ts).
async function updateQuoteStatusTool({ orgId, userId }: OrgUser, { quoteId, status }: z.output<typeof updateQuoteStatusSchema>): Promise<string> {
  const quote = await updateQuoteStatus(orgId, quoteId, status);
  if (!quote) throw new Error("Tilbuddet findes ikke.");
  const synced = status === "accepteret" ? await syncProjectToExternalSystem(orgId, userId, quote.projectId) : null;
  return json({
    updated: true,
    quote: { id: quote.id, projectId: quote.projectId, version: quote.version, status: quote.status, sentAt: quote.sentAt, acceptedAt: quote.acceptedAt },
    ...(synced ? { externalCase: { system: synced.system, caseId: synced.ref, caseNumber: synced.caseNumber, message: externalSyncText(synced) } } : {}),
  });
}

// Svaret har den opdaterede linjepost og tilbuddets nye totaler.
// En ændret pris uden nyt grundlag er brugerens egen (AI'en retter på brugerens vegne); ellers bevares det eksisterende grundlag.
async function updateQuoteItemTool(orgId: string, { quoteItemId, trade, priceSource: sourceInput, ...fields }: z.output<typeof updateQuoteItemSchema>): Promise<string> {
  const priceChanged = (["estimatedHours", "hourlyRate", "estimatedMaterials", "fixedPrice"] as const).some((field) => fields[field] !== undefined);
  let priceSource: PriceSource | undefined;
  try {
    priceSource = sourceInput ? await resolvePriceSource(orgId, sourceInput) : priceChanged ? manualPriceSource("Prisen er rettet af brugeren i chatten.") : undefined;
  } catch (err) {
    if (err instanceof PriceSourceError) return `Linjeposten blev ikke rettet: ${err.message}`;
    throw err;
  }
  const item = await updateQuoteItemFields(orgId, quoteItemId, { ...fields, trade: trade === "" ? null : trade, priceSource });
  if (!item) throw new Error("Linjeposten findes ikke.");
  const quote = await getQuoteWithItems(orgId, item.quoteId);
  return json({ updated: true, item: itemJson(item), quote: quote ? quoteJson(quote) : undefined });
}

async function deleteQuoteItemTool(orgId: string, { quoteItemId }: z.output<typeof deleteQuoteItemSchema>): Promise<string> {
  const item = await getQuoteItem(orgId, quoteItemId);
  if (!item || !(await deleteQuoteItem(orgId, quoteItemId))) throw new Error("Linjeposten findes ikke.");
  const quote = await getQuoteWithItems(orgId, item.quoteId);
  return json({ deleted: true, item: { id: item.id, description: item.description }, quote: quote ? quoteJson(quote) : undefined });
}

const invoiceJson = ({ invoice, customerName }: InvoiceWithCustomer) => ({
  id: invoice.id,
  source: invoice.source,
  number: invoice.invoiceNumber,
  customer: customerName,
  status: invoice.status,
  amountInclVat: invoice.amount,
  currency: invoice.currency,
  invoiceDate: invoice.invoiceDate,
});

const MAX_UNLINKED_INVOICES = 30;

async function getUnbilledWork(orgId: string): Promise<string> {
  const [projects, unlinked] = await Promise.all([getUnbilledProjects(orgId), getUnlinkedInvoices(orgId)]);
  const total = projects.reduce((sum, p) => sum + (p.quotedAmount ?? 0), 0);
  return json({
    currency: "DKK",
    count: projects.length,
    totalUnbilledExclVat: round(total),
    projectsWithoutQuote: projects.filter((p) => p.quotedAmount === null).length,
    projects: projects.map((p) => ({
      id: p.project.id,
      title: p.project.title,
      address: p.project.address,
      customer: p.customerName,
      status: p.project.status,
      quotedAmountExclVat: p.quotedAmount === null ? null : round(p.quotedAmount),
      completedAt: p.project.completedAt?.slice(0, 10) ?? null,
      daysSinceCompleted: p.daysSinceCompleted,
    })),
    // Til link_invoice_to_project, hvis en af fakturaerne hører til en af sagerne ovenfor.
    unlinkedInvoices: unlinked.slice(0, MAX_UNLINKED_INVOICES).map(invoiceJson),
    unlinkedInvoicesTotal: unlinked.length,
    note:
      "En sag tæller som ufaktureret, når den er i gang eller afsluttet og ingen faktura er koblet til den. Importerede historiske sager er udeladt. " +
      "Tilbudsbeløb er ekskl. moms; fakturabeløb er inkl. moms.",
  });
}

async function linkInvoiceToProjectTool(orgId: string, { projectId, invoiceId }: z.output<typeof linkInvoiceToProjectSchema>): Promise<string> {
  const created = await linkInvoiceToProject(orgId, projectId, invoiceId, "manual");
  return json({ linked: true, alreadyLinked: !created, projectId, invoiceId });
}

async function autoLinkInvoicesTool(orgId: string): Promise<string> {
  const { linked, ambiguousCustomers } = await autoLinkInvoices(orgId);
  return json({
    linked,
    ambiguousCustomers: ambiguousCustomers.length ? ambiguousCustomers : undefined,
    note: ambiguousCustomers.length
      ? "Kunderne under ambiguousCustomers har flere ufakturerede sager, og beløbet matchede ingen af dem entydigt; deres fakturaer skal kobles manuelt med link_invoice_to_project."
      : undefined,
  });
}

async function getProjectTypeStatsTool(orgId: string, { type }: z.output<typeof getProjectTypeStatsSchema>): Promise<string> {
  return json(await getProjectTypeStats(orgId, type));
}

async function findSimilarProjectsTool(orgId: string, { project_type, area_m2, max_results }: z.output<typeof findSimilarProjectsSchema>): Promise<string> {
  return json(await findSimilarProjects(orgId, { projectType: project_type, areaM2: area_m2, maxResults: max_results }));
}

async function calculateEstimateTool(orgId: string, { project_type, area_m2, modifiers }: z.output<typeof calculateEstimateSchema>): Promise<string> {
  return json(await calculateEstimate(orgId, { projectType: project_type, areaM2: area_m2, modifiers }));
}

const pctText = (value: number) => `${Math.round(value * 1000) / 10} %`;

function pricingRuleJson(rule: PricingRule) {
  return {
    projectType: rule.projectType,
    unit: rule.unit,
    defaultPricePerUnit: rule.defaultPricePerUnit,
    minPricePerUnit: rule.minPricePerUnit,
    maxPricePerUnit: rule.maxPricePerUnit,
    split: { materials: pctText(rule.materialPct), labor: pctText(rule.laborPct), margin: pctText(rule.marginPct) },
    notes: rule.notes,
    updatedAt: rule.updatedAt,
  };
}

export async function managePricingRules(orgId: string, input: z.output<typeof managePricingRulesSchema>): Promise<string> {
  if (input.action === "list") {
    const rules = await listPricingRules(orgId);
    return rules.length
      ? json({ rules: rules.map(pricingRuleJson) })
      : "Der er ingen prisregler endnu. Opret en med action 'set', fx project_type 'malerarbejde' og default_price_per_unit 350.";
  }
  try {
    const { rule, created } = await setPricingRule(orgId, {
      projectType: input.project_type!,
      defaultPricePerUnit: input.default_price_per_unit,
      minPricePerUnit: input.min_price_per_unit,
      maxPricePerUnit: input.max_price_per_unit,
      materialPct: input.material_pct,
      laborPct: input.labor_pct,
      marginPct: input.margin_pct,
      notes: input.notes,
    });
    return json({ [created ? "created" : "updated"]: true, rule: pricingRuleJson(rule) });
  } catch (err) {
    // Valideringsfejl (andele, min/max) er forventelige og går til AI'en som svar.
    if (err instanceof PricingRuleError) return `Prisreglen blev ikke gemt: ${err.message}`;
    throw err;
  }
}

// --- Import af historiske sager fra en uploadet fil (kun chat; filen er brugerens egen, se files/analysis.ts) ---

// Filen parses igen ved hvert kald, så confirm_import gemmer præcis det, preview_import viste for samme mapping.
async function loadImportPreview(userId: string, fileId: string, mapping: z.output<typeof previewImportSchema>["mapping"]): Promise<{ fileName: string; preview: ImportPreview }> {
  const file = getUpload(fileId, userId);
  if (!file) throw new Error("Filen findes ikke længere (uploadede filer gemmes i 1 time). Bed brugeren om at uploade den igen.");
  const preview = buildImportPreview(readImportSheet(await readFile(file.path), file.name), mapping);
  return { fileName: file.name, preview };
}

function sampleJson(preview: ImportPreview) {
  return preview.sample.map((p) => ({
    title: p.title,
    address: p.address,
    type: p.type,
    squareMeters: p.squareMeters,
    customer: p.customerName,
    startDate: p.startDate,
    completedDate: p.completedDate,
    total: p.total,
    items: p.items.map((i) => ({ description: i.description, trade: i.trade, hours: i.hours, hourlyRate: i.hourlyRate, materials: i.materials })),
    rows: p.sourceRows,
  }));
}

async function previewImport({ orgId, userId }: OrgUser, { fileId, mapping }: z.output<typeof previewImportSchema>): Promise<string> {
  const { fileName, preview } = await loadImportPreview(userId, fileId, mapping);
  const context = await importContext(orgId, preview.projects);
  return json({
    fileName,
    sheet: preview.sheet,
    rows: preview.totalRows,
    projects: preview.projectCount,
    lineItems: preview.lineItemCount,
    customers: { inFile: preview.customerCount, new: context.newCustomers, existing: context.existingCustomers },
    mapping: mappingText(preview),
    unmappedColumns: preview.unmappedColumns.map((c) => `${c.column}=${c.header}`),
    skippedRows: preview.skippedRowCount ? { count: preview.skippedRowCount, examples: preview.skippedRows } : undefined,
    possibleDuplicates: context.existingAddresses || undefined,
    warnings: preview.warnings.length ? preview.warnings : undefined,
    currency: "DKK",
    sample: sampleJson(preview),
    importedAs: "Alle sager importeres som afsluttede med ét accepteret tilbud; faktiske timer og materialer sættes lig de estimerede.",
  });
}

async function confirmImport({ orgId, userId }: OrgUser, { fileId, mapping }: z.output<typeof confirmImportSchema>): Promise<string> {
  const { fileName, preview } = await loadImportPreview(userId, fileId, mapping);
  if (!preview.projects.length) throw new Error("Filen indeholder ingen sager at importere.");
  const result = await importProjects(orgId, preview.projects);
  return json({
    imported: true,
    fileName,
    projects: result.projects,
    customersCreated: result.customersCreated,
    customersReused: result.customersReused,
    lineItems: result.lineItems,
    skippedRows: preview.skippedRowCount || undefined,
  });
}

// Til bekræftelseskortet: samme preview som tool'et gemmer; fejler det (fx udløbet fil), svares AI'en direkte uden kort.
export async function confirmImportDetails(userId: string, input: z.output<typeof confirmImportSchema>) {
  const { orgId } = await resolveOrg(userId, "Import");
  const { fileName, preview } = await loadImportPreview(userId, input.fileId, input.mapping);
  const context = await importContext(orgId, preview.projects);
  return {
    fileName,
    projects: preview.projectCount,
    lineItems: preview.lineItemCount,
    newCustomers: context.newCustomers,
    existingCustomers: context.existingCustomers,
    possibleDuplicates: context.existingAddresses,
    skippedRows: preview.skippedRowCount,
    mapping: mappingText(preview),
    sample: preview.sample.slice(0, 3).map((p) => ({ title: p.title, type: p.type, squareMeters: p.squareMeters, total: p.total })),
    warnings: preview.warnings,
  };
}

// Sager og tilbud er organisationens egne data: kræver en aktiv bruger i en organisation (resolveOrg).
interface OrgUser {
  orgId: string;
  userId: string;
}

async function resolveOrgUser(userId: string): Promise<OrgUser> {
  const { orgId, user } = await resolveOrg(userId, "Sager og tilbud");
  return { orgId, userId: user.email };
}

function defineConstructionTool<S extends z.ZodObject>(tool: ToolSpec<S, string>): ConnectorTool {
  return {
    ...tool,
    run: async (ctx, input) => {
      const args = tool.schema.parse(input);
      return tool.run((await resolveOrgUser(ctx.userId)).orgId, args);
    },
  };
}

// Som defineConstructionTool, men med brugerens id (fx til brugerens personlige forbindelser).
function defineOrgUserTool<S extends z.ZodObject>(tool: ToolSpec<S, OrgUser>): ConnectorTool {
  return {
    ...tool,
    run: async (ctx, input) => {
      const args = tool.schema.parse(input);
      return tool.run(await resolveOrgUser(ctx.userId), args);
    },
  };
}

// Import-tools skal også bruge brugerens id (uploadede filer kan kun slås op af ejeren) og findes kun i chatten.
function defineImportTool<S extends z.ZodObject>(tool: ToolSpec<S, OrgUser>): ConnectorTool {
  return {
    ...tool,
    chatOnly: true,
    run: async (ctx, input) => {
      const args = tool.schema.parse(input);
      return tool.run(await resolveOrgUser(ctx.userId), args);
    },
  };
}

// Alle tools har en auditAction, så også opslag logges i audit-loggen.
export const constructionTools: ConnectorTool[] = [
  defineConstructionTool({
    name: "list_projects",
    auditAction: "project.list",
    description: "Viser organisationens sager (byggesager/opgaver), nyeste først. Kan filtreres på status, kunde og projekttype.",
    schema: listProjectsSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: listProjects,
  }),
  defineConstructionTool({
    name: "get_project",
    auditAction: "project.view",
    description: "Henter én sag med kunde og alle tilbud på sagen, inkl. linjeposter og totaler i DKK.",
    schema: getProjectSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: getProjectDetails,
  }),
  defineConstructionTool({
    name: "create_project",
    auditAction: "project.create",
    description:
      "Opretter en ny sag med titel og evt. adresse, projekttype, areal i m², kunde og deadline. Sagen får status 'ny'. " +
      "Brug en kort, ensartet projekttype (fx 'fraflytning'), så sagen kan indgå i statistikken for typen.",
    schema: createProjectSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: createProjectTool,
  }),
  defineConstructionTool({
    name: "update_project",
    auditAction: "project.update",
    description: "Opdaterer en sags status, noter eller deadline. Status 'afsluttet' registrerer afslutningstidspunktet.",
    schema: updateProjectSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: updateProjectTool,
  }),
  defineConstructionTool({
    name: "list_project_customers",
    auditAction: "customer.list",
    description:
      "Viser organisationens kunderegister til sager og tilbud (ikke e-conomic). Kan søge på navn eller kontaktperson. Brug den til at finde customerId til create_project.",
    schema: listProjectCustomersSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: listProjectCustomers,
  }),
  defineConstructionTool({
    name: "create_project_customer",
    auditAction: "customer.create",
    description: "Opretter en kunde i organisationens kunderegister til sager og tilbud (ikke i e-conomic). Tjek først med list_project_customers, at kunden ikke findes.",
    schema: createProjectCustomerSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: createProjectCustomer,
  }),
  defineOrgUserTool({
    name: "create_quote",
    auditAction: "quote.create",
    description:
      "Opretter et tilbud på en sag med linjeposter (beskrivelse, fag, estimerede timer, timepris i DKK og estimerede materialer i DKK). " +
      "Hvert nyt tilbud på samme sag bliver en ny version. Returnerer tilbuddet med linjetotaler og samlet total i DKK. " +
      "Brug calculate_estimate, find_similar_projects eller get_project_type_stats først, så timer og priser bygger på organisationens prisregler og historik. " +
      "Angiv for hver linje priceSource: hvor prisen kommer fra (prisregel med dens projekttype som reference, en tidligere sag med dens id, eller dit eget skøn), " +
      "en kort begrundelse med tallene og hvor sikker prisen er. Er det et skøn, så forklar grundlaget. Brugeren ser grundlaget på tilbudssiden; kunden ser det aldrig.",
    schema: createQuoteSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: createQuoteTool,
  }),
  defineConstructionTool({
    name: "get_quote",
    auditAction: "quote.view",
    description: "Henter et tilbud med alle linjeposter, linjetotaler og beregnet total (timer, arbejdsløn, materialer) i DKK.",
    schema: getQuoteSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: getQuoteTool,
  }),
  defineConstructionTool({
    name: "compare_quote_to_actuals",
    auditAction: "quote.compare",
    description:
      "Sammenligner et tilbuds estimerede timer, materialer og kostpris med de faktiske tal pr. linjepost og samlet. " +
      "Returnerer forskel og procentafvigelse. Linjer uden faktiske tal tæller ikke med i totalen.",
    schema: compareQuoteToActualsSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: compareQuoteToActuals,
  }),
  defineConstructionTool({
    name: "record_actuals",
    auditAction: "quote_item.actuals",
    description:
      "Registrerer faktiske timer og/eller faktiske materialer i DKK på en linjepost i et tilbud, fx når sagen er udført. " +
      "Tallene er totaler for linjeposten og erstatter en tidligere registrering. Returnerer afvigelsen mod estimatet.",
    schema: recordActualsSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: recordActuals,
  }),
  defineConstructionTool({
    name: "generate_quote_pdf",
    auditAction: "quote.pdf",
    description:
      "Genererer en professionel PDF af et tilbud klar til at sende til kunden: firmalogo og -oplysninger, kunde, sag, linjeposter, " +
      "totaler ekskl. og inkl. moms og betingelser. Returnerer et download-link.",
    schema: generateQuotePdfSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: generateQuotePdfTool,
  }),
  defineImportTool({
    name: "preview_import",
    auditAction: "import.preview",
    description:
      "Læser en uploadet Excel- eller CSV-fil med historiske sager og viser, hvordan den vil blive importeret: kolonnemapping, antal rækker, sager, kunder og linjeposter, " +
      "advarsler og de første 5 sager. Gemmer intet. Rækker med samme sagsnavn (eller adresse) bliver linjeposter på samme sag. " +
      "Retter brugeren mappingen, så kald den igen med mapping.",
    schema: previewImportSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: previewImport,
  }),
  defineImportTool({
    name: "confirm_import",
    auditAction: "import.projects",
    description:
      "Importerer sagerne fra en uploadet fil med samme mapping som det preview, brugeren har godkendt: opretter kunder (uden dubletter på navn), " +
      "afsluttede sager, ét accepteret tilbud pr. sag og linjeposter med faktiske tal lig de estimerede. Brug kun efter preview_import og brugerens ja.",
    schema: confirmImportSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: confirmImport,
  }),
  defineConstructionTool({
    name: "get_project_type_stats",
    auditAction: "project.stats",
    description:
      "Giver gennemsnitlig tilbudspris og faktisk kostpris pr. m², gennemsnitlige timer og gennemsnitlige materialeomkostninger for en projekttype (fx 'fraflytning'), " +
      "baseret på organisationens afsluttede sager. Hvert gennemsnit oplyser, hvor mange sager det bygger på. Brug den, før du foreslår priser i et nyt tilbud.",
    schema: getProjectTypeStatsSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: getProjectTypeStatsTool,
  }),
  defineConstructionTool({
    name: "find_similar_projects",
    auditAction: "project.similar",
    description:
      "Finder lignende afsluttede sager for at estimere pris og tidsforbrug. Typen matches løst ('tag' finder 'tagudskiftning', 'tagarbejde' og 'nyt tag'); " +
      "med area_m2 vises sager i lignende størrelse først. For hver sag: kunde, type, areal, tilbudssum, pris pr. m², afslutningsdato, timer og tilbudslinjer; " +
      "plus gennemsnit, minimum og maksimum pr. m².",
    schema: findSimilarProjectsSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: findSimilarProjectsTool,
  }),
  defineConstructionTool({
    name: "calculate_estimate",
    auditAction: "project.estimate",
    description:
      "Beregner prisestimat for et projekt baseret på prisregler, historiske sager og modifiers. Prisreglens standardpris × areal bruges, ellers historikkens gennemsnit pr. m². " +
      "Opdelt i materialer, arbejdsløn, dækningsbidrag og tillæg (asbest +15 %, stillads +10 %, lang_kørsel +5 %). " +
      "confidence: high = prisregel og historik, medium = én af dem, low = ingen data (så er der intet estimat). Nævn altid, hvad estimatet bygger på.",
    schema: calculateEstimateSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: calculateEstimateTool,
  }),
  defineConstructionTool({
    name: "manage_pricing_rules",
    auditAction: "pricing_rule.manage",
    description:
      "Viser eller opsætter prisregler for projekttyper. 'list' viser alle regler; 'set' opretter eller opdaterer reglen for en type " +
      "(standard-, minimums- og maksimumspris pr. m² i DKK ekskl. moms, fordeling på materialer/arbejdsløn/dækningsbidrag som brøker, standard 0.40/0.50/0.10). " +
      "Felter, der ikke angives, beholder deres værdi.",
    schema: managePricingRulesSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: managePricingRules,
  }),
  defineOrgUserTool({
    name: "update_quote_status",
    auditAction: "quote.status",
    description:
      "Ændrer et tilbuds status til udkast, sendt, accepteret eller afvist. 'sendt' sætter afsendelsesdatoen (som også bliver datoen på PDF'en), " +
      "'accepteret' sætter acceptdatoen. Sagens egen status ændres ikke; brug update_project til det.",
    schema: updateQuoteStatusSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: updateQuoteStatusTool,
  }),
  defineConstructionTool({
    name: "update_quote_item",
    auditAction: "quote_item.update",
    description:
      "Retter en linjepost i et tilbud: tekst, fag, estimerede timer, timepris i DKK, estimerede materialer i DKK eller en fast pris for hele linjen i DKK. Kun de angivne felter ændres. " +
      "Siger brugeren et samlet beløb for tilbuddet (fx '85.000 kr'), så sæt fixedPrice på linjen. " +
      "Ændres timer, timepris, materialer eller fast pris, genberegnes tilbuddets total. Faktiske tal registreres med record_actuals.",
    schema: updateQuoteItemSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: updateQuoteItemTool,
  }),
  defineConstructionTool({
    name: "delete_quote_item",
    auditAction: "quote_item.delete",
    description: "Sletter en linjepost fra et tilbud og genberegner tilbuddets total. Tilbuddets sidste linjepost kan ikke slettes.",
    schema: deleteQuoteItemSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    run: deleteQuoteItemTool,
  }),
  defineConstructionTool({
    name: "get_unbilled_work",
    auditAction: "project.unbilled",
    description:
      "Finder sager der er udført men ikke faktureret endnu. Viser titel, adresse, kunde, tilbudsbeløb, afslutningsdato og dage siden, ældste først, " +
      "og det samlede ufakturerede beløb. Viser også synkroniserede fakturaer, der ikke er koblet til en sag.",
    schema: getUnbilledWorkSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: (orgId) => getUnbilledWork(orgId),
  }),
  defineConstructionTool({
    name: "link_invoice_to_project",
    auditAction: "project_invoice.link",
    description: "Kobler en synkroniseret faktura (fx fra Dinero) til en sag, så sagen ikke længere tæller som ufaktureret. Faktura-id'et findes i get_unbilled_work.",
    schema: linkInvoiceToProjectSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: linkInvoiceToProjectTool,
  }),
  defineConstructionTool({
    name: "auto_link_invoices",
    auditAction: "project_invoice.autolink",
    description:
      "Kobler automatisk synkroniserede fakturaer til ufakturerede sager, når kundenavnet matcher, og fakturaen er dateret efter sagens oprettelse. " +
      "Har kunden flere mulige sager, kobles kun den, hvis tilbudspris inkl. moms svarer til fakturabeløbet; ellers springes kunden over og skal kobles manuelt.",
    schema: autoLinkInvoicesSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: (orgId) => autoLinkInvoicesTool(orgId),
  }),
];

// --- Til bekræftelsesboksen i chatten: navne og nuværende værdier i stedet for id'er. Opslag, der fejler, giver bare færre detaljer;
// selve handlingen tjekker organisationen igen, når den køres. ---

// undefined, hvis brugeren ikke kan slås op; kortet vises så bare med id'er, og handlingen afvises, når den køres.
async function orgIdFor(userId: string): Promise<string | undefined> {
  try {
    return (await resolveOrg(userId, "Sager og tilbud")).orgId;
  } catch (err) {
    console.warn(`Bekræftelseskort uden opslag for ${userId}:`, err instanceof Error ? err.message : err);
    return undefined;
  }
}

export async function createProjectConfirmDetails(userId: string, input: z.output<typeof createProjectSchema>) {
  const { title, address, type, squareMeters, customerId, deadline, notes } = input;
  const orgId = await orgIdFor(userId);
  const customer = orgId && customerId ? await warnOnFailure(getCustomer(orgId, customerId), "Bekræftelseskort: opslag fejlede", null) : null;
  return {
    title,
    address,
    type: type ? normalizeProjectType(type) : undefined,
    squareMeters,
    customer: customer?.name ?? (customerId ? `Ukendt kunde (${customerId})` : undefined),
    deadline,
    notes,
  };
}

export function createProjectCustomerConfirmDetails(input: z.output<typeof createProjectCustomerSchema>) {
  const { name, contactPerson, email, phone, address, notes } = input;
  return { name, contactPerson, email, phone, address, notes };
}

export async function createQuoteConfirmDetails(userId: string, input: z.output<typeof createQuoteSchema>) {
  const orgId = await orgIdFor(userId);
  const project = orgId ? await warnOnFailure(getProject(orgId, input.projectId), "Bekræftelseskort: opslag fejlede", null) : null;
  const lines = input.items.map((item) => ({ ...item, lineTotal: round(item.estimatedHours * item.hourlyRate + item.estimatedMaterials) }));
  return {
    project: project?.title ?? input.projectId,
    address: project?.address ?? undefined,
    lines,
    totalHours: round(lines.reduce((sum, l) => sum + l.estimatedHours, 0)),
    total: round(lines.reduce((sum, l) => sum + l.lineTotal, 0)),
    notes: input.notes,
  };
}

// from/to for hvert felt, der ændres; felter, der ikke ændres, udelades. from er undefined, hvis den nuværende værdi ikke kunne slås op.
export async function updateProjectConfirmDetails(userId: string, input: z.output<typeof updateProjectSchema>) {
  const { projectId, status, notes, deadline } = input;
  const orgId = await orgIdFor(userId);
  const project = orgId ? await warnOnFailure(getProject(orgId, projectId), "Bekræftelseskort: opslag fejlede", null) : null;
  return {
    project: project?.title ?? projectId,
    status: status !== undefined ? { from: project ? project.status : undefined, to: status } : undefined,
    deadline: deadline !== undefined ? { from: project ? project.deadline : undefined, to: deadline } : undefined,
    notes: notes !== undefined ? { from: project ? project.notes : undefined, to: notes === "" ? null : notes } : undefined,
  };
}

export async function recordActualsConfirmDetails(userId: string, input: z.output<typeof recordActualsSchema>) {
  const { quoteItemId, actualHours, actualMaterials } = input;
  const orgId = await orgIdFor(userId);
  const item = orgId ? await warnOnFailure(getQuoteItem(orgId, quoteItemId), "Bekræftelseskort: opslag fejlede", null) : null;
  const quote = orgId && item ? await warnOnFailure(getQuote(orgId, item.quoteId), "Bekræftelseskort: opslag fejlede", null) : null;
  const project = orgId && quote ? await warnOnFailure(getProject(orgId, quote.projectId), "Bekræftelseskort: opslag fejlede", null) : null;
  return {
    item: item?.description ?? quoteItemId,
    trade: item?.trade ?? undefined,
    project: project?.title,
    quoteVersion: quote?.version,
    hours: actualHours !== undefined ? { estimated: item ? item.estimatedHours : undefined, from: item ? item.actualHours : undefined, to: actualHours } : undefined,
    materials: actualMaterials !== undefined ? { estimated: item ? item.estimatedMaterials : undefined, from: item ? item.actualMaterials : undefined, to: actualMaterials } : undefined,
  };
}

// Sag, version og tilbudspris til kortene for tilbud og linjeposter; felter, der ikke kan slås op, udelades.
async function quoteContext(orgId: string | undefined, quoteId: string) {
  const quote = orgId ? await warnOnFailure(getQuoteWithItems(orgId, quoteId), "Bekræftelseskort: opslag fejlede", null) : null;
  const project = orgId && quote ? await warnOnFailure(getProject(orgId, quote.quote.projectId), "Bekræftelseskort: opslag fejlede", null) : null;
  return { quote, project };
}

export async function updateQuoteStatusConfirmDetails(userId: string, input: z.output<typeof updateQuoteStatusSchema>) {
  const orgId = await orgIdFor(userId);
  const { quote, project } = await quoteContext(orgId, input.quoteId);
  return {
    project: project?.title ?? (quote ? undefined : input.quoteId),
    address: project?.address ?? undefined,
    version: quote?.quote.version,
    amount: quote ? round(quotedPrice(quote)) : undefined,
    status: { from: quote ? quote.quote.status : undefined, to: input.status },
  };
}

// from/to for hvert felt, der ændres, og linjetotalen før og efter.
export async function updateQuoteItemConfirmDetails(userId: string, input: z.output<typeof updateQuoteItemSchema>) {
  const orgId = await orgIdFor(userId);
  const item = orgId ? await warnOnFailure(getQuoteItem(orgId, input.quoteItemId), "Bekræftelseskort: opslag fejlede", null) : null;
  const { quote, project } = item ? await quoteContext(orgId, item.quoteId) : { quote: null, project: null };
  const trade = input.trade === "" ? null : input.trade;
  const change = <T>(to: T | undefined, from: T | null | undefined) => (to === undefined ? undefined : { from: item ? from : undefined, to });
  const after = item
    ? {
        ...item,
        estimatedHours: input.estimatedHours ?? item.estimatedHours,
        hourlyRate: input.hourlyRate ?? item.hourlyRate,
        estimatedMaterials: input.estimatedMaterials ?? item.estimatedMaterials,
        fixedPrice: input.fixedPrice === undefined ? item.fixedPrice : input.fixedPrice,
      }
    : null;
  return {
    item: item?.description ?? input.quoteItemId,
    project: project?.title,
    quoteVersion: quote?.quote.version,
    description: change(input.description, item?.description),
    trade: change(trade, item?.trade),
    estimatedHours: change(input.estimatedHours, item?.estimatedHours),
    hourlyRate: change(input.hourlyRate, item?.hourlyRate),
    estimatedMaterials: change(input.estimatedMaterials, item?.estimatedMaterials),
    fixedPrice: change(input.fixedPrice, item?.fixedPrice),
    lineTotal: item && after ? { from: round(estimatedLineTotal(item)), to: round(estimatedLineTotal(after)) } : undefined,
  };
}

// Kaster, hvis linjeposten ikke findes, eller den er tilbuddets sidste; så får AI'en fejlen i stedet for et kort.
export async function deleteQuoteItemConfirmDetails(userId: string, input: z.output<typeof deleteQuoteItemSchema>) {
  const { orgId } = await resolveOrgUser(userId);
  const item = await getQuoteItem(orgId, input.quoteItemId);
  if (!item) throw new Error("Linjeposten findes ikke.");
  const items = await getQuoteItems(orgId, item.quoteId);
  if (items.length <= 1) throw new Error(LAST_QUOTE_ITEM_ERROR);
  const { quote, project } = await quoteContext(orgId, item.quoteId);
  const lineTotal = estimatedLineTotal(item);
  return {
    item: item.description,
    trade: item.trade ?? undefined,
    estimatedHours: item.estimatedHours,
    hourlyRate: item.hourlyRate,
    estimatedMaterials: item.estimatedMaterials,
    lineTotal: round(lineTotal),
    project: project?.title,
    quoteVersion: quote?.quote.version,
    remainingItems: items.length - 1,
    // Totalen er linjernes sum efter sletningen (quote-items.ts genberegner den).
    quoteTotal: quote ? { from: round(quotedPrice(quote)), to: round(quote.totals.estimatedTotal - lineTotal) } : undefined,
  };
}

export async function linkInvoiceConfirmDetails(userId: string, input: z.output<typeof linkInvoiceToProjectSchema>) {
  const orgId = await orgIdFor(userId);
  const [project, invoice] = orgId
    ? await Promise.all([warnOnFailure(getProject(orgId, input.projectId), "Bekræftelseskort: opslag fejlede", null), warnOnFailure(getInvoiceWithCustomer(orgId, input.invoiceId), "Bekræftelseskort: opslag fejlede", null)])
    : [null, null];
  const projectCustomer = orgId && project?.customerId ? await warnOnFailure(getCustomer(orgId, project.customerId), "Bekræftelseskort: opslag fejlede", null) : null;
  return {
    project: project?.title ?? input.projectId,
    address: project?.address ?? undefined,
    projectCustomer: projectCustomer?.name,
    invoice: invoice ? invoiceJson(invoice) : { id: input.invoiceId },
  };
}

// Viser de koblinger, der vil blive lavet; er der ingen, får AI'en svaret direkte uden kort.
export async function autoLinkInvoicesConfirmDetails(userId: string) {
  const { orgId } = await resolveOrgUser(userId);
  const plan = await planAutoLinks(orgId);
  return {
    links: plan.links.map(({ project, invoice }) => ({
      project: project.title,
      invoiceNumber: invoice.invoice.invoiceNumber,
      customer: invoice.customerName,
      amountInclVat: invoice.invoice.amount,
      invoiceDate: invoice.invoice.invoiceDate,
    })),
    ambiguousCustomers: plan.ambiguousCustomers,
  };
}

import { manualPriceSource, type PriceSource } from "../../db/price-sources.js";
import * as z from "zod/v4";
import { type Customer, type CustomerInput, getCustomers } from "../../db/customers.js";
import { getInboxItem, type InboxItem, leadSchema, markProcessed, type ParsedLead } from "../../db/inbox.js";
import type { ProjectInput } from "../../db/projects.js";
import type { QuoteItemInput } from "../../db/quote-items.js";
import { DEFAULT_TIME_ZONE } from "../../lib/format.js";
import { createDeal, findExistingCustomer, missingCustomerFields } from "../quotes/create-deal.js";

export { findExistingCustomer, normalizeCustomerName } from "../quotes/create-deal.js";

// Sag og tilbud fra en kundehenvendelse, som indbakke-agenten har fundet (inbox_items med classification "lead").
// Selve oprettelsen (kunde, sag, tilbud, linjer, berigelse og oprydning) er createDeal (connectors/quotes/create-deal.ts);
// her laves planen ud fra henvendelsen, og henvendelsen markeres bagefter som behandlet.
// Kunden genbruges, hvis den allerede findes i organisationen; ellers oprettes den. Tilbuddet er et udkast med én samlet linje,
// som får en fast pris (price_override) eller ingen pris endnu. Henvendelsen markeres som behandlet og kobles til sag og tilbud.
// Alle opslag og oprettelser sker i brugerens organisation.

export const createQuoteFromLeadSchema = z.object({
  inbox_item_id: z.uuid().describe("Henvendelsens id fra list_inbox_leads"),
  price_override: z.number().positive().max(1_000_000_000).optional().describe("Samlet pris i DKK ekskl. moms, hvis brugeren har sagt en; ellers oprettes tilbuddet uden pris"),
  notes: z.string().trim().min(1).max(5000).optional().describe("Ekstra noter til tilbuddet, fx forbehold"),
});

export type CreateQuoteFromLeadInput = z.output<typeof createQuoteFromLeadSchema>;

const URGENCY_NAMES: Record<NonNullable<ParsedLead["urgency"]>, string> = { urgent: "Haster", normal: "Normal", flexible: "Fleksibel" };

export interface LeadPlan {
  item: InboxItem;
  customer: { existing: Customer; matchedOn: "email" | "navn"; fill: Partial<CustomerInput> } | { new: CustomerInput };
  project: ProjectInput;
  line: QuoteItemInput;
  quoteNotes: string | null;
}

// Forventelige stop (henvendelsen findes ikke, er behandlet eller er ikke et lead); beskeden går direkte til AI'en.
export class LeadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LeadError";
  }
}

const clean = (value: string | null | undefined) => value?.trim() || null;
const capitalize = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);

// parsed_data kan mangle (parsingen fejlede) eller være skrevet af en ældre version; ugyldige felter bliver null.
function leadData(item: InboxItem): ParsedLead {
  const parsed = leadSchema.safeParse(item.parsedData ?? {});
  return parsed.success ? parsed.data : leadSchema.parse({});
}

function receivedText(item: InboxItem): string {
  if (!item.receivedAt) return "";
  return ` ${new Intl.DateTimeFormat("da-DK", { dateStyle: "long", timeStyle: "short", timeZone: DEFAULT_TIME_ZONE }).format(new Date(item.receivedAt))}`;
}

// Hvad der vil blive oprettet; ændrer intet. Bruges både til bekræftelseskortet og selve oprettelsen.
export async function planQuoteFromLead(orgId: string, input: CreateQuoteFromLeadInput): Promise<LeadPlan> {
  const item = await getInboxItem(orgId, input.inbox_item_id);
  if (!item) throw new LeadError("Henvendelsen findes ikke.");
  if (item.classification !== "lead") throw new LeadError("Mailen er ikke en kundehenvendelse (lead), så der kan ikke oprettes et tilbud fra den.");
  if (item.processed) throw new LeadError("Henvendelsen er allerede behandlet, og der er oprettet sag og tilbud fra den. Brug list_inbox_leads med include_processed for at se dem.");

  const lead = leadData(item);
  const email = clean(lead.contact_email) ?? clean(item.fromEmail);
  const name = clean(lead.customer_name) ?? clean(lead.contact_person) ?? clean(item.fromName) ?? email ?? "Ukendt kunde";
  const fields: CustomerInput = {
    name,
    contactPerson: clean(lead.contact_person) ?? clean(item.fromName),
    email,
    phone: clean(lead.contact_phone),
    address: clean(lead.address),
  };

  const match = findExistingCustomer(await getCustomers(orgId), name, email);
  // En eksisterende kunde beholder sine oplysninger; kun tomme felter udfyldes fra henvendelsen.
  const fill = match ? missingCustomerFields(match.customer, fields) : {};

  const type = clean(lead.project_type);
  const address = clean(lead.address);
  const description = clean(lead.description);
  const title = [type && capitalize(type), address].filter(Boolean).join(", ") || clean(item.subject) || `Henvendelse fra ${name}`;
  const requirements = lead.special_requirements.map((r) => r.trim()).filter(Boolean);
  const projectNotes = [
    description,
    requirements.length ? `Særlige krav: ${requirements.join(", ")}` : null,
    lead.urgency ? `Hastegrad: ${URGENCY_NAMES[lead.urgency]}` : null,
    `Oprettet fra mail fra ${item.fromEmail ?? name}${receivedText(item)}${item.subject ? `: "${item.subject}"` : ""}.`,
  ].filter(Boolean);

  return {
    item,
    customer: match ? { existing: match.customer, matchedOn: match.matchedOn, fill } : { new: fields },
    project: {
      title: title.slice(0, 200),
      address,
      type,
      squareMeters: lead.area_m2 !== null && lead.area_m2 > 0 ? lead.area_m2 : null,
      notes: projectNotes.join("\n"),
    },
    line: {
      description: (description ?? clean(item.subject) ?? "Arbejde jf. henvendelse").slice(0, 1000),
      fixedPrice: input.price_override ?? null,
    },
    quoteNotes: input.notes ?? null,
  };
}

const NO_PRICE = "Intet beløb sat endnu — angiv pris";

// Til bekræftelseskortet: kunde (ny eller eksisterende), sag og tilbudsbeløb.
export function leadPlanDetails(plan: LeadPlan) {
  const customer = "existing" in plan.customer ? { ...plan.customer.existing, ...plan.customer.fill } : plan.customer.new;
  return {
    customer: customer.name,
    customerStatus: "existing" in plan.customer ? `Eksisterende kunde (matchet på ${plan.customer.matchedOn})` : "Ny kunde oprettes",
    contactPerson: customer.contactPerson,
    email: customer.email,
    phone: customer.phone,
    project: plan.project.title,
    address: plan.project.address,
    type: plan.project.type,
    squareMeters: plan.project.squareMeters,
    description: plan.line.description,
    amount: plan.line.fixedPrice ?? null,
    amountText: plan.line.fixedPrice ? undefined : NO_PRICE,
    notes: plan.quoteNotes,
  };
}

// Opretter (eller genbruger) kunden, sagen og tilbuddet og markerer henvendelsen som behandlet. lines erstatter planens ene
// samlede linje (indbakke-agenten fordeler prisen på flere poster, jobs/process-lead.ts); kun kode kan angive dem, ikke AI'en.
// priceSource er prisgrundlaget for den samlede linje (salgsagentens estimat); en price_override uden grundlag er brugerens pris.
// createdBy: brugeren eller postkassens ejer (email), tilbuddet tæller hos (db/quotes.ts).
export async function createQuoteFromLead(orgId: string, input: CreateQuoteFromLeadInput, lines?: QuoteItemInput[], priceSource?: PriceSource | null, createdBy?: string | null) {
  const plan = await planQuoteFromLead(orgId, input);
  const lineSource = priceSource ?? (plan.line.fixedPrice ? manualPriceSource("Prisen er angivet af brugeren ved oprettelse fra henvendelsen.") : null);
  const quoteLines = lines?.length ? lines : [{ ...plan.line, priceSource: lineSource }];
  const deal = await createDeal(orgId, {
    customer: "existing" in plan.customer ? { existing: plan.customer.existing, fill: plan.customer.fill } : { new: plan.customer.new },
    project: plan.project,
    lines: quoteLines,
    quoteNotes: plan.quoteNotes,
    source: "inbox",
    createdBy,
  });
  await markProcessed(orgId, plan.item.id, deal.project.id, deal.quote.id);
  const { customer, project, bbr, estimate } = deal;
  const enrichment = { bbr, estimate };
  const lineId = deal.items[0]!.id;

  const amount = quoteLines.reduce((sum, line) => sum + (line.fixedPrice ?? 0), 0) || null;
  return {
    created: true,
    projectId: project.id,
    quoteId: deal.quote.id,
    quoteItemId: lineId,
    customer: {
      id: customer.id,
      name: customer.name,
      existing: deal.customerExisting,
      contactPerson: customer.contactPerson,
      email: customer.email,
      phone: customer.phone,
    },
    project: { title: project.title, type: project.type, address: project.address, squareMeters: project.squareMeters },
    description: plan.line.description,
    amountExclVat: amount,
    amountText: amount ? undefined : NO_PRICE,
    bbr: enrichment.bbr,
    estimate: enrichment.estimate,
    nextSteps: [
      amount
        ? "Ret pris: update_quote_item med fixedPrice på quoteItemId"
        : enrichment.estimate?.total
          ? "Sæt pris: foreslå estimatet (estimate.total) og kald update_quote_item med fixedPrice på quoteItemId, når brugeren har godkendt eller rettet beløbet"
          : "Sæt pris: spørg brugeren om beløbet og kald update_quote_item med fixedPrice på quoteItemId",
      "Tilføj poster: der er ikke et tool til at tilføje linjer til et eksisterende tilbud; create_quote på sagen laver en ny version med alle linjer",
      "Send tilbud: send_quote_email med quoteId, når tilbuddet har en pris",
    ],
  };
}

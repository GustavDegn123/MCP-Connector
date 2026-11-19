import { createCustomer, type Customer, type CustomerInput, deleteCustomer, getCustomer, getCustomers, updateCustomer } from "../../db/customers.js";
import { calculateEstimate, type Estimate } from "../../db/project-estimates.js";
import { priceSourceFromEstimate } from "../../db/price-sources.js";
import { createProject, deleteProject, getProject, type Project, type ProjectInput, type ProjectSource, setProjectBbrData } from "../../db/projects.js";
import { createQuoteItems, type QuoteItem, type QuoteItemInput } from "../../db/quote-items.js";
import { createQuote, deleteQuote, type Quote } from "../../db/quotes.js";
import { logWarning, warnOnFailure } from "../../lib/log.js";
import { type BbrResult, lookupBbr } from "../bbr/api.js";

// Kunde, sag og tilbud i ét: fælles for tilbud fra en henvendelse (connectors/inbox/quote-from-lead.ts) og tilbud, brugeren
// opretter direkte (POST /api/quotes). Kunden genbruges, hvis den findes i organisationen; sagen og tilbuddet (udkast) oprettes
// med linjerne, og sagen beriges med BBR-data og et prisestimat. Fejler en oprettelse, slettes det, der nåede at blive oprettet.

// Forventelige stop med en besked til brugeren (fx en kunde fra en anden organisation); status er HTTP-svaret.
export class DealError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = "DealError";
  }
}

// --- Kunde-match ---

// Firmaendelser og tegnsætning tæller ikke med, så "Hansen Ejendomme ApS" og "hansen ejendomme" er samme kunde.
export function normalizeCustomerName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[.,&/()'"-]/g, " ")
    .split(/\s+/)
    .filter((word) => word && !["aps", "a", "s", "as", "i", "is", "ivs", "k", "ks"].includes(word))
    .join(" ");
}

// Match på email først. På navn kun ved samme normaliserede navn, og ikke hvis kunden har en anden email end den nye:
// tilbuddet sendes til kundens email, så et forkert match ville sende det til en anden.
export function findExistingCustomer(customers: Customer[], name: string | null, email: string | null): { customer: Customer; matchedOn: "email" | "navn" } | null {
  const wantedEmail = email?.toLowerCase();
  if (wantedEmail) {
    const byEmail = customers.find((c) => c.email?.trim().toLowerCase() === wantedEmail);
    if (byEmail) return { customer: byEmail, matchedOn: "email" };
  }
  const wantedName = name ? normalizeCustomerName(name) : "";
  if (!wantedName) return null;
  const byName = customers.filter((c) => normalizeCustomerName(c.name) === wantedName && (!c.email || !wantedEmail));
  return byName.length === 1 ? { customer: byName[0]!, matchedOn: "navn" } : null;
}

// En eksisterende kunde beholder sine oplysninger; kun tomme felter udfyldes fra de nye.
export function missingCustomerFields(existing: Customer, fields: Partial<CustomerInput>): Partial<CustomerInput> {
  const fill: Partial<CustomerInput> = {};
  for (const key of ["contactPerson", "email", "phone", "address"] as const) {
    if (!existing[key] && fields[key]) fill[key] = fields[key];
  }
  return fill;
}

// --- Berigelse ---

// BBR-data for adressen (gemmes på sagen) og et prisestimat ud fra prisregler og historik. Begge er valgfri kontekst: fejler de,
// logges det, og tilbuddet er oprettet alligevel (feltet er så null eller found: false). Et estimat, kalderen allerede har
// beregnet (til linjens pris), genbruges.
export async function enrichProject(orgId: string, projectId: string, project: Pick<ProjectInput, "address" | "type" | "squareMeters">, known?: Estimate | null): Promise<{ bbr: BbrResult | null; estimate: Estimate | null }> {
  const [bbr, estimate] = await Promise.all([
    project.address ? warnOnFailure(lookupBbr(project.address), "BBR-opslag til sagen fejlede", null) : Promise.resolve(null),
    known !== undefined
      ? Promise.resolve(known)
      : project.type && project.squareMeters
        ? warnOnFailure(calculateEstimate(orgId, { projectType: project.type, areaM2: project.squareMeters }), "Prisestimat til sagen fejlede", null)
        : Promise.resolve(null),
  ]);
  if (bbr?.found) {
    await warnOnFailure(
      setProjectBbrData(orgId, projectId, { ...bbr.building, formatted_address: bbr.formatted_address, coordinates: bbr.coordinates, fetched_at: new Date().toISOString() }),
      "BBR-data kunne ikke gemmes på sagen",
      undefined,
    );
  }
  return { bbr, estimate };
}

// --- Oprettelse ---

export type DealCustomer =
  // En kunde, brugeren har valgt; skal tilhøre organisationen.
  | { id: string }
  // En kunde, der allerede er matchet (fx i bekræftelseskortet for en henvendelse); fill udfylder tomme felter.
  | { existing: Customer; fill?: Partial<CustomerInput> }
  // Nye oplysninger: genbruger en eksisterende kunde med samme email eller navn, ellers oprettes den.
  | { new: CustomerInput };

export interface DealInput {
  customer: DealCustomer;
  project: Omit<ProjectInput, "customerId">;
  lines: QuoteItemInput[];
  quoteNotes?: string | null;
  source: ProjectSource;
  // Allerede beregnet estimat (fx til linjens pris), så berigelsen ikke beregner det igen.
  estimate?: Estimate | null;
  // Brugeren (email), tilbuddet oprettes for; tæller i brugerens månedlige tilbud (db/quotes.ts: createdBy).
  createdBy?: string | null;
}

export interface Deal {
  customer: Customer;
  customerExisting: boolean;
  project: Project;
  quote: Quote;
  items: QuoteItem[];
  bbr: BbrResult | null;
  estimate: Estimate | null;
}

async function resolveCustomer(orgId: string, input: DealCustomer): Promise<{ customer: Customer; existing: boolean }> {
  if ("id" in input) {
    const customer = await getCustomer(orgId, input.id);
    if (!customer) throw new DealError("Kunden findes ikke.", 404);
    return { customer, existing: true };
  }
  const fillIn = async (customer: Customer, fill: Partial<CustomerInput>) =>
    ({ customer: (Object.keys(fill).length ? await updateCustomer(orgId, customer.id, fill) : null) ?? customer, existing: true });
  if ("existing" in input) return fillIn(input.existing, input.fill ?? {});
  const found = findExistingCustomer(await getCustomers(orgId), input.new.name, input.new.email ?? null);
  if (found) return fillIn(found.customer, missingCustomerFields(found.customer, input.new));
  return { customer: await createCustomer(orgId, input.new), existing: false };
}

// Det, der nåede at blive oprettet, slettes igen (nyeste først); oprydningsfejl logges, den oprindelige fejl kastes videre.
async function cleanUp(steps: (() => Promise<void>)[]): Promise<void> {
  for (const step of steps.reverse()) {
    await step().catch((err: unknown) => logWarning("Kunne ikke rydde op efter fejlet tilbud", err));
  }
}

export async function createDeal(orgId: string, input: DealInput): Promise<Deal> {
  if (!input.lines.length) throw new DealError("Tilbuddet skal have mindst én linje.");
  const { customer, existing } = await resolveCustomer(orgId, input.customer);
  const undo: (() => Promise<void>)[] = existing ? [] : [() => deleteCustomer(orgId, customer.id)];
  try {
    const project = await createProject(orgId, { ...input.project, customerId: customer.id }, input.source);
    undo.push(() => deleteProject(orgId, project.id));
    const quote = await createQuote(orgId, { projectId: project.id, notes: input.quoteNotes ?? null, createdBy: input.createdBy });
    // Eksplicit, selvom sagen sletter sine tilbud (cascade): oprydningen afhænger så ikke af fremmednøglen.
    undo.push(() => deleteQuote(orgId, quote.id));
    const items = await createQuoteItems(orgId, quote.id, input.lines);
    const { bbr, estimate } = await enrichProject(orgId, project.id, input.project, input.estimate);
    return { customer, customerExisting: existing, project, quote, items, bbr, estimate };
  } catch (err) {
    await cleanUp(undo);
    throw err;
  }
}

// --- Direkte fra brugeren (POST /api/quotes og POST /api/projects/:id/quotes) ---

export const NO_PRICE_LINE = "Arbejde jf. aftale";

const clean = (value: string | null | undefined) => value?.trim() || null;
const capitalize = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);

// Én samlet linje: prisen fra estimatet (prisregel eller historik), når opgavetype og mængde er kendt; ellers uden pris.
async function priceLine(orgId: string, type: string | null, squareMeters: number | null, description: string): Promise<{ line: QuoteItemInput; estimate: Estimate | null }> {
  const estimate = type && squareMeters ? await warnOnFailure(calculateEstimate(orgId, { projectType: type, areaM2: squareMeters }), "Prisestimat til nyt tilbud fejlede", null) : null;
  return { line: { description: description.slice(0, 1000), fixedPrice: estimate?.total ?? null, priceSource: priceSourceFromEstimate(estimate, squareMeters) }, estimate };
}

export interface ManualQuoteInput {
  customer: { customerId: string } | { name: string; contactPerson?: string; email?: string; phone?: string; address?: string };
  project: { title?: string; address?: string; type?: string; squareMeters?: number; description?: string };
}

export interface CreatedQuote {
  quoteId: string;
  projectId: string;
  customerId: string;
  customerExisting: boolean;
  amountExclVat: number | null;
}

// Et tilbud uden henvendelse: kunde (valgt eller ny), sag (source "manual") og et udkast med én linje.
export async function createManualQuote(orgId: string, input: ManualQuoteInput, createdBy?: string | null): Promise<CreatedQuote> {
  const customer: DealCustomer =
    "customerId" in input.customer
      ? { id: input.customer.customerId }
      : {
          new: {
            name: input.customer.name.trim(),
            contactPerson: clean(input.customer.contactPerson),
            email: clean(input.customer.email),
            phone: clean(input.customer.phone),
            address: clean(input.customer.address),
          },
        };
  const type = clean(input.project.type);
  const address = clean(input.project.address) ?? ("customerId" in input.customer ? null : clean(input.customer.address));
  const description = clean(input.project.description);
  const squareMeters = input.project.squareMeters ?? null;
  const customerName = "customerId" in input.customer ? null : input.customer.name.trim();
  const title = clean(input.project.title) ?? ([type && capitalize(type), address].filter(Boolean).join(", ") || `Tilbud${customerName ? ` til ${customerName}` : ""}`);

  const { line, estimate } = await priceLine(orgId, type, squareMeters, description ?? title);
  const deal = await createDeal(orgId, {
    customer,
    project: { title: title.slice(0, 200), address, type, squareMeters, notes: description },
    lines: [line],
    source: "manual",
    estimate,
    createdBy,
  });
  return { quoteId: deal.quote.id, projectId: deal.project.id, customerId: deal.customer.id, customerExisting: deal.customerExisting, amountExclVat: line.fixedPrice ?? null };
}

// En ny tilbudsversion på en eksisterende sag (fx tillægstilbud). Prisen som for et nyt tilbud ud fra sagens type og areal.
export async function createQuoteForProject(orgId: string, projectId: string, createdBy?: string | null): Promise<CreatedQuote> {
  const project = await getProject(orgId, projectId);
  if (!project) throw new DealError("Sagen findes ikke.", 404);
  if (!project.customerId) throw new DealError("Sagen har ingen kunde. Tilknyt en kunde, før der laves et tilbud.", 409);
  const { line } = await priceLine(orgId, project.type, project.squareMeters, clean(project.notes)?.split("\n")[0] ?? NO_PRICE_LINE);
  const quote = await createQuote(orgId, { projectId: project.id, createdBy });
  try {
    await createQuoteItems(orgId, quote.id, [line]);
  } catch (err) {
    await deleteQuote(orgId, quote.id).catch((cleanupErr: unknown) => logWarning("Kunne ikke rydde op efter fejlet tilbud", cleanupErr));
    throw err;
  }
  return { quoteId: quote.id, projectId: project.id, customerId: project.customerId, customerExisting: true, amountExclVat: line.fixedPrice ?? null };
}

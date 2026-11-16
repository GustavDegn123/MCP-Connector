import { splitAddress } from "../connectors/ordrestyring/tools.js";
import type { OrdrestyringApi, OrdrestyringDebtor, OrdrestyringQuoteLine } from "../connectors/ordrestyring/types.js";
import { getAgentSettings, isPaused } from "../db/agent-settings.js";
import { type Customer, getCustomer } from "../db/customers.js";
import { type ExternalRef, getProject, getProjectExternalRefs, type Project, setProjectExternalRef, updateProject } from "../db/projects.js";
import { estimatedLineTotal } from "../db/quote-items.js";
import { getQuotes, getQuoteWithItems, representativeQuote, type QuoteWithItems } from "../db/quotes.js";
import { isConnected, recordAudit, withConnection } from "../services/index.js";
import { round2 } from "../lib/listing.js";
import { logWarning } from "../lib/log.js";

// Når et tilbud accepteres, oprettes sagen også i brugerens sagssystem, så arbejdet kan planlægges og registreres der:
// kunden findes (email eller navn) eller oprettes som debitor, og sagen oprettes med tilbudslinjerne. Koblingen gemmes på
// sagen (projects.external_ref) og vises i dens aktivitet; mangler kolonnen, skrives den i sagens noter i stedet.
// Kun Ordrestyring.dk kan skrives til i dag; Minubas klient kan kun læse, så Minuba springes over, indtil den kan.
// Kaldes efter accepten og fejler aldrig udad: en fejl her må ikke vælte selve accepten (logges som advarsel).

export interface ExternalSyncResult {
  system: ExternalRef["system"];
  ref: string;
  caseNumber: string | null;
  // true, hvis sagen allerede var koblet, og intet blev oprettet.
  existing: boolean;
}

const SYSTEM_NAMES: Record<ExternalRef["system"], string> = { ordrestyring: "Ordrestyring", minuba: "Minuba" };

const same = (a: string | null | undefined, b: string | null | undefined) => Boolean(a && b && a.trim().toLowerCase() === b.trim().toLowerCase());

// Ordrestyring-debitoren for kunden: samme email, ellers samme navn. Absalo-kunder har intet CVR-felt endnu.
export function matchDebtor(debtors: OrdrestyringDebtor[], customer: Pick<Customer, "name" | "email">): OrdrestyringDebtor | undefined {
  return debtors.find((d) => same(d.email, customer.email)) ?? debtors.find((d) => same(d.name, customer.name));
}

// Tilbudslinjerne som én linje pr. post: linjens samlede pris som 1 stk., da Absalo-linjer blander timer og materialer.
export function quoteLines(quote: QuoteWithItems | undefined): OrdrestyringQuoteLine[] {
  return (quote?.items ?? [])
    .map((item) => ({ description: item.description, unit: "stk", quantity: 1, unitPrice: round2(estimatedLineTotal(item)) }))
    .filter((line) => line.unitPrice > 0);
}

async function findOrCreateDebtor(client: OrdrestyringApi, customer: Customer | null): Promise<OrdrestyringDebtor | null> {
  if (!customer) return null;
  const existing = matchDebtor(await client.debtors(), customer);
  if (existing) return existing;
  return client.createDebtor({ name: customer.name, email: customer.email, phone: customer.phone, contactPerson: customer.contactPerson, ...splitAddress(customer.address) });
}

async function syncToOrdrestyring(client: OrdrestyringApi, project: Project, customer: Customer | null, quote: QuoteWithItems | undefined): Promise<ExternalRef> {
  const debtor = await findOrCreateDebtor(client, customer);
  const created = await client.createCase({
    title: project.title,
    description: [project.type ? `Opgave: ${project.type}` : null, project.squareMeters ? `Areal: ${project.squareMeters} m²` : null, "Oprettet fra et accepteret tilbud i ABSALO."].filter(Boolean).join("\n"),
    debtorId: debtor?.id ?? null,
    caseType: project.type,
    ...splitAddress(project.address ?? customer?.address),
    endDate: project.deadline,
    quoteLines: quoteLines(quote),
  });
  return { system: "ordrestyring", caseId: String(created.id), caseNumber: created.caseNumber, debtorId: debtor ? String(debtor.id) : null, syncedAt: new Date().toISOString() };
}

// Gemmer koblingen; uden kolonnen tilføjes en linje til sagens noter, så det stadig kan ses på sagen.
async function saveRef(orgId: string, project: Project, ref: ExternalRef): Promise<void> {
  if (await setProjectExternalRef(orgId, project.id, ref)) return;
  const line = `Sag #${ref.caseNumber ?? ref.caseId} oprettet i ${SYSTEM_NAMES[ref.system]} ${ref.syncedAt.slice(0, 10)}`;
  await updateProject(orgId, project.id, { notes: [project.notes?.trim(), line].filter(Boolean).join("\n") });
}

// userId er brugeren, hvis forbindelse bruges (forbindelserne er personlige). null, hvis intet system er forbundet,
// Projektagenten er pauset (Agenter-siden), sagen ikke findes, eller oprettelsen fejlede.
export async function syncProjectToExternalSystem(orgId: string, userId: string, projectId: string): Promise<ExternalSyncResult | null> {
  try {
    const project = await getProject(orgId, projectId);
    if (!project) return null;
    const current = (await getProjectExternalRefs(orgId, [projectId]).catch(() => new Map<string, ExternalRef>())).get(projectId);
    if (current) return { system: current.system, ref: current.caseId, caseNumber: current.caseNumber, existing: true };
    if (isPaused(await getAgentSettings(orgId), "project")) return null;

    // Via service layer'et: Ordrestyring skal være slået til for organisationen og forbundet af brugeren.
    if (!(await isConnected(userId, "ordrestyring"))) return null;

    const [customer, quotes] = await Promise.all([
      project.customerId ? getCustomer(orgId, project.customerId) : Promise.resolve(null),
      getQuotes(orgId, { projectId }).then((rows) => Promise.all(rows.map((q) => getQuoteWithItems(orgId, q.id)))),
    ]);
    const quote = representativeQuote(quotes.filter((q): q is QuoteWithItems => q !== null));
    const ref = await withConnection({ userId, channel: "agent" }, "ordrestyring", (client) => syncToOrdrestyring(client, project, customer, quote));
    await saveRef(orgId, project, ref);
    await recordAudit({
      channel: "agent",
      org_id: orgId,
      user_id: userId,
      connector: "ordrestyring",
      action: "external_case.create",
      tool_name: "project_agent",
      description: `Sag #${ref.caseNumber ?? ref.caseId} oprettet i ${SYSTEM_NAMES[ref.system]} for ${project.title}`,
      input: { project_id: project.id, quote_id: quote?.quote.id ?? null },
      output: { ...ref },
    });
    return { system: ref.system, ref: ref.caseId, caseNumber: ref.caseNumber, existing: false };
  } catch (err) {
    logWarning(`Sagen ${projectId} kunne ikke oprettes i det eksterne sagssystem`, err);
    return null;
  }
}

// Til notifikationer og tool-svar: "Sag #2026-010 oprettet i Ordrestyring".
export function externalSyncText(result: ExternalSyncResult): string {
  return `Sag #${result.caseNumber ?? result.ref} ${result.existing ? "findes allerede" : "oprettet"} i ${SYSTEM_NAMES[result.system]}`;
}

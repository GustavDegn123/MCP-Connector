import { type AuditEntry, logAudit, sanitizeForAudit } from "../db/audit.js";
import { getUserByEmail } from "../db/users.js";
import type { ConnectorTool } from "../tools/types.js";
import { warnOnFailure } from "../lib/log.js";
import type { ServiceContext } from "./connections.js";

// Audit-loggen for både tools (runTool i services/tools.ts) og agenter (recordAudit). Kaster aldrig: handlingen er udført.

const MAX_OUTPUT_CHARS = 10 * 1024;

// Læsende tools logges ikke, medmindre de eksplicit har en auditAction.
export function isAudited(tool: ConnectorTool): boolean {
  return Boolean(tool.auditAction) || tool.annotations?.readOnlyHint !== true;
}

// Toolene returnerer tekst; JSON gemmes som objekt, så det kan søges i, ellers som { text }.
function outputForAudit(output: string): Record<string, unknown> {
  if (output.length > MAX_OUTPUT_CHARS) return { text: output.slice(0, MAX_OUTPUT_CHARS), truncated: true, length: output.length };
  try {
    const parsed: unknown = JSON.parse(output);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return sanitizeForAudit(parsed as Record<string, unknown>);
    return { value: sanitizeForAudit(parsed) };
  } catch {
    // Svaret er almindelig tekst, ikke JSON: gemmes som tekst (forventet for mange tools).
    return { text: output };
  }
}

// Danske navne til handlingerne; bruges i beskrivelsen og i view_audit_log.
export const ACTION_LABELS: Record<string, string> = {
  "email.send": "Mail sendt",
  "calendar.create": "Kalenderbegivenhed oprettet",
  "file.upload": "Fil uploadet",
  "task.create": "Opgave oprettet",
  "task.complete": "Opgave fuldført",
  "message.post": "Besked sendt",
  "invoice.create": "Fakturakladde oprettet",
  "invoice.book": "Faktura bogført",
  "contact.create": "Kontakt oprettet",
  "reminder.send": "Betalingspåmindelse sendt",
  "presentation.create": "Præsentation genereret",
  "project.list": "Sager vist",
  "project.view": "Sag vist",
  "project.create": "Sag oprettet",
  "project.update": "Sag opdateret",
  "project.stats": "Statistik for projekttype hentet",
  "customer.list": "Kunder vist",
  "customer.create": "Kunde oprettet",
  "quote.create": "Tilbud oprettet",
  "quote.update": "Tilbudslinje tilføjet",
  "quote.accept": "Tilbud markeret som accepteret",
  "quote.view": "Tilbud vist",
  "quote.compare": "Tilbud sammenlignet med faktiske tal",
  "quote_item.actuals": "Registrerede faktiske tal",
  "agent.overview": "Viste agent-oversigten",
  "sync.status": "Tjekkede sync-status",
  "sync.invoices": "Hentede synkede fakturaer",
  "sync.contacts": "Hentede synkede kontakter",
  "sync.invoice": "Viste fakturaoplysninger",
  "sync.revenue": "Viste omsætningsoverblik",
  "import.preview": "Import af sager forhåndsvist",
  "import.projects": "Sager importeret",
  "quote.pdf": "Genererede tilbuds-PDF",
  "quote.status": "Ændrede tilbudsstatus",
  "quote_item.update": "Opdaterede linjepost",
  "quote_item.delete": "Slettede linjepost",
  "project.unbilled": "Tjekkede ufaktureret arbejde",
  "project_invoice.link": "Koblede faktura til sag",
  "project_invoice.autolink": "Koblede fakturaer til sager automatisk",
  "document.create": "Dokument tilknyttet",
  "quote.decision": "Kundens svar på tilbud registreret",
  "external_case.create": "Sag oprettet i eksternt sagssystem",
};

export const actionLabel = (action: string) => ACTION_LABELS[action] ?? action;

// Det felt i inputtet, der bedst beskriver handlingen (emne, titel, kunde osv.).
const SUMMARY_FIELDS: [field: string, label: string][] = [
  ["subject", "emne"],
  ["title", "titel"],
  ["summary", "titel"],
  ["path", "fil"],
  ["name", "navn"],
  ["customerNumber", "kunde nr."],
  ["draftInvoiceNumber", "kladde nr."],
  ["channel", "kanal"],
  ["type", "projekttype"],
];

function describe(action: string, input: Record<string, unknown>): string {
  const label = actionLabel(action);
  for (const [field, fieldLabel] of SUMMARY_FIELDS) {
    const value = input[field];
    if (typeof value === "string" || typeof value === "number") {
      const text = String(value);
      return `${label} (${fieldLabel}: ${text.length > 120 ? `${text.slice(0, 120)}…` : text})`;
    }
  }
  return label;
}

// Kaldes efter en gennemført handling. Kaster aldrig: audit-fejl må ikke ramme brugeren.
export async function auditToolCall(tool: ConnectorTool, ctx: ServiceContext, input: unknown, output: string): Promise<void> {
  try {
    const action = tool.auditAction ?? tool.name;
    const sanitizedInput = input && typeof input === "object" && !Array.isArray(input) ? sanitizeForAudit(input as Record<string, unknown>) : { value: sanitizeForAudit(input) };
    const user = await warnOnFailure(getUserByEmail(ctx.userId), "Audit: brugerens organisation kunne ikke slås op", null);
    await logAudit({
      org_id: user?.orgId ?? null,
      user_id: ctx.userId,
      connector: tool.connector ?? "unknown",
      action,
      tool_name: tool.name,
      description: describe(action, sanitizedInput),
      input: sanitizedInput,
      output: outputForAudit(output),
      confirmed: ctx.confirmed === true,
      metadata: { channel: ctx.channel ?? "unknown" },
    });
  } catch (err) {
    console.error("Audit log fejl:", err);
  }
}

// Handlinger uden for tool-kald: agentens egne skrivninger og brugerens godkendelser på Agenter-siden. Input renses for
// hemmeligheder som ved tools, og kanalen gemmes i metadata.
export async function recordAudit(entry: Omit<AuditEntry, "metadata"> & { channel: NonNullable<ServiceContext["channel"]> }): Promise<void> {
  const { channel, input, ...rest } = entry;
  await logAudit({ ...rest, input: input ? sanitizeForAudit(input) : undefined, metadata: { channel } });
}

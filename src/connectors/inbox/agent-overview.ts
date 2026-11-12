import { listAgentActions } from "../../db/agent-actions.js";
import { DEFAULT_AGENT_SETTINGS, effectiveTasks, getAgentSettings } from "../../db/agent-settings.js";
import { getCustomers } from "../../db/customers.js";
import { listDocuments } from "../../db/documents.js";
import { getUnprocessedItems, leadSchema } from "../../db/inbox.js";
import { getUnbilledProjects } from "../../db/project-invoices.js";
import { listProjectOverviews, statusGroup } from "../../db/project-overview.js";
import { daysUntil, phaseOf } from "../../db/project-phase.js";
import { round } from "../../db/project-stats.js";
import { getProjects } from "../../db/projects.js";
import { estimatedLineTotal } from "../../db/quote-items.js";
import { getQuotes, getQuotesWithItemsForProjects, quotedPrice } from "../../db/quotes.js";
import { getSyncedInvoices, invoiceState, today } from "../../db/sync.js";
import { listPendingFollowups, quoteResponseSchema } from "./followups.js";
import { capitalize } from "./quote-email.js";
import { logWarning } from "../../lib/log.js";

// Agent-oversigten: det, agenterne har forberedt til brugeren, samlet i ét svar til chattens startskærm (GET /api/agents/overview)
// og chat-toolet get_agent_overview. Bygger på de samme funktioner som de enkelte tools, så tallene stemmer med dem.
// count er det fulde antal; items er højst MAX_ITEMS. Indbakke-opslag er begrænset af listInboxItems (200 rækker).

export const MAX_ITEMS = 5;
const PREVIEW_LENGTH = 160;

async function inquiries(orgId: string) {
  const leads = await getUnprocessedItems(orgId, "lead");
  return {
    count: leads.length,
    items: leads.slice(0, MAX_ITEMS).map((item) => {
      const parsed = leadSchema.safeParse(item.parsedData ?? {});
      const lead = parsed.success ? parsed.data : null;
      return {
        id: item.id,
        from_name: item.fromName ?? lead?.customer_name ?? lead?.contact_person ?? item.fromEmail,
        subject: item.subject,
        project_type: lead?.project_type ?? null,
        received_at: item.receivedAt ?? item.createdAt,
      };
    }),
  };
}

// Udkast, der kan sendes: de har en pris (samme krav som send_quote_email) og er sagens nyeste version. En afsluttet eller
// annulleret sag venter ikke på et tilbud.
async function draftQuotes(orgId: string) {
  const drafts = await getQuotes(orgId, { status: "udkast" });
  if (!drafts.length) return { count: 0, items: [] };
  const [projects, customers, quotes] = await Promise.all([
    getProjects(orgId),
    getCustomers(orgId),
    getQuotesWithItemsForProjects(orgId, [...new Set(drafts.map((q) => q.projectId))]),
  ]);
  const projectsById = new Map(projects.map((p) => [p.id, p]));
  const customerNames = new Map(customers.map((c) => [c.id, c.name]));
  const quotesById = new Map(quotes.map((q) => [q.quote.id, q]));

  const ready = drafts.flatMap((draft) => {
    const quote = quotesById.get(draft.id);
    const project = projectsById.get(draft.projectId);
    if (!quote || !project || !quote.items.some((item) => estimatedLineTotal(item) > 0)) return [];
    if (["afsluttet", "annulleret"].includes(statusGroup(project.status))) return [];
    if (quotes.some((q) => q.quote.projectId === draft.projectId && q.quote.version > draft.version)) return [];
    return [
      {
        quote_id: draft.id,
        customer_name: (project.customerId ? customerNames.get(project.customerId) : undefined) ?? null,
        project_type: capitalize(project.type ?? project.title),
        total: round(quotedPrice(quote)),
        created_at: draft.createdAt,
      },
    ];
  });
  return { count: ready.length, items: ready.slice(0, MAX_ITEMS) };
}

// De tilbud, list_pending_followups viser som manglende opfølgning; dem, der har ventet længst, står først.
async function followupsNeeded(orgId: string) {
  const { groups } = await listPendingFollowups(orgId);
  const quotes = groups.flatMap((group) => group.quotes).sort((a, b) => (b.daysSinceSent ?? 0) - (a.daysSinceSent ?? 0));
  return {
    count: quotes.length,
    items: quotes.slice(0, MAX_ITEMS).map((q) => ({
      quote_id: q.quoteId,
      customer_name: q.customer,
      project_type: q.project,
      total: round(q.amountExclVat),
      days_since_sent: q.daysSinceSent,
      followup_count: q.followups,
    })),
  };
}

// Kundesvar, der ikke er håndteret. has_draft: salgsagenten har et svar-udkast, der venter på Godkendelser; uden et udkast
// skriver agenten et ved næste kørsel, medmindre svar på kundesvar er slået fra (replies_enabled).
async function customerResponses(orgId: string) {
  const [responses, pending, settings] = await Promise.all([
    getUnprocessedItems(orgId, "quote_response"),
    listAgentActions(orgId, { status: "pending_approval" }),
    getAgentSettings(orgId).catch((err: unknown) => {
      logWarning("Agentindstillingerne til agent-oversigten kunne ikke hentes", err);
      return DEFAULT_AGENT_SETTINGS;
    }),
  ]);
  const drafted = new Set(pending.filter((a) => a.actionType === "reply_to_question").map((a) => a.inboxItemId));
  return {
    count: responses.length,
    replies_enabled: effectiveTasks(settings).replies,
    items: responses.slice(0, MAX_ITEMS).map((item) => {
      const parsed = quoteResponseSchema.safeParse(item.parsedData);
      return {
        id: item.id,
        from_name: item.fromName ?? item.fromEmail,
        subject: item.subject,
        // Et kort uddrag af mailen til chattens startskærm.
        preview: item.bodyPreview ? item.bodyPreview.replace(/\s+/g, " ").trim().slice(0, PREVIEW_LENGTH) : null,
        response_type: parsed.success ? parsed.data.response_type : null,
        has_draft: drafted.has(item.id),
        received_at: item.receivedAt ?? item.createdAt,
      };
    }),
  };
}

// Samme afgrænsning som get_unbilled_work: tilbudsbeløb ekskl. moms; sager uden tilbud tæller med i antallet.
async function unbilledWork(orgId: string) {
  const projects = await getUnbilledProjects(orgId);
  return { count: projects.length, total_amount: round(projects.reduce((sum, p) => sum + (p.quotedAmount ?? 0), 0)) };
}

// Samme afgrænsning som get_revenue_summary: fakturaer i DKK, beløb inkl. moms.
async function overdueInvoices(orgId: string) {
  const now = today();
  const invoices = await getSyncedInvoices(orgId, undefined, { lean: true });
  const overdue = invoices.filter((i) => (i.currency ?? "DKK") === "DKK" && invoiceState(i, now) === "overdue");
  return { count: overdue.length, total_amount: round(overdue.reduce((sum, i) => sum + (i.amount ?? 0), 0)) };
}

// Det, der gør et aktivt projekt værd at kigge på: overskredet budget, passeret deadline før afleveringen og, under
// udførelsen, ingen dokumenter. Samme fase- og budgetregler som Projekter-siden (db/project-phase.ts).
export type ProjectIssue = { kind: "budget"; amount: number } | { kind: "deadline"; date: string; days: number } | { kind: "documents" };

async function projectsAttention(orgId: string, now = new Date()) {
  const [projects, documents] = await Promise.all([
    listProjectOverviews(orgId),
    listDocuments(orgId).catch((err) => {
      logWarning("Dokumenterne til agent-oversigten kunne ikke hentes", err);
      return null;
    }),
  ]);
  const withDocuments = documents ? new Set(documents.map((d) => d.projectId).filter(Boolean)) : null;
  const flagged = projects.flatMap((p) => {
    const phase = phaseOf(p, now);
    if (!phase) return [];
    const issues: ProjectIssue[] = [];
    if (p.budget && p.budget.spent > p.budget.total) issues.push({ kind: "budget", amount: round(p.budget.spent - p.budget.total) });
    const daysLeft = (phase === "ordre" || phase === "udforelse") && p.deadline ? daysUntil(p.deadline, now) : null;
    if (daysLeft !== null && daysLeft < 0) issues.push({ kind: "deadline", date: p.deadline!, days: -daysLeft });
    if (phase === "udforelse" && withDocuments && !withDocuments.has(p.id)) issues.push({ kind: "documents" });
    if (!issues.length) return [];
    return [{ id: p.id, title: p.title, customer_name: p.customer?.name ?? null, phase, severity: issues.some((i) => i.kind !== "documents") ? "danger" : "warning", issues }];
  });
  // Overskridelser først, derefter efter titel.
  flagged.sort((a, b) => (a.severity === b.severity ? a.title.localeCompare(b.title, "da") : a.severity === "danger" ? -1 : 1));
  return { count: flagged.length, items: flagged.slice(0, MAX_ITEMS) };
}

export async function getAgentOverview(orgId: string) {
  const [leads, quotes_draft, followups_needed, customer_responses, unbilled_work, overdue_invoices, projects_attention] = await Promise.all([
    inquiries(orgId),
    draftQuotes(orgId),
    followupsNeeded(orgId),
    customerResponses(orgId),
    unbilledWork(orgId),
    overdueInvoices(orgId),
    projectsAttention(orgId),
  ]);
  return { inquiries: leads, quotes_draft, followups_needed, customer_responses, unbilled_work, overdue_invoices, projects_attention };
}

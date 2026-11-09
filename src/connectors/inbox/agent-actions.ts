import { type AgentAction, type AgentActionType, claimForApproval, getAgentAction, rejectAgentAction, releaseAfterFailure } from "../../db/agent-actions.js";
import { logAudit } from "../../db/audit.js";
import { getInboxItem, setInboxItemProcessed } from "../../db/inbox.js";
import { getProject } from "../../db/projects.js";
import { estimatedLineTotal } from "../../db/quote-items.js";
import { getQuoteWithItems } from "../../db/quotes.js";
import type { User } from "../../db/users.js";
import { errorMessage, warnOnFailure } from "../../lib/log.js";
import { refreshTokenIfNeeded } from "../microsoft/auth.js";
import { sendMessage, sendMessageSchema } from "../microsoft/mail.js";
import { sendQuoteFollowup } from "./followups.js";
import { capitalize, sendQuoteEmail } from "./quote-email.js";

// Godkendelse af salgsagentens forberedte mails (jobs/process-lead.ts og sales-pipeline.ts): "Godkend" sender mailen fra den
// godkendende brugers Outlook — tilbudsmailen med PDF via sendQuoteEmail, opfølgningen via sendQuoteFollowup (som tæller
// tilbuddets followup_count op), ellers mailen som den er — og "Afvis" dropper den og logger årsagen. status_update er kun en
// notifikation og kan hverken godkendes eller afvises.
// Kun en ventende handling kan godkendes, og godkendelsen låses før afsendelsen, så mailen aldrig sendes to gange. Fejler
// afsendelsen, venter handlingen igen med fejlen. Alt sker i brugerens organisation.

// Forventelige stop med HTTP-status; beskeden vises direkte for brugeren.
export class AgentActionError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409,
  ) {
    super(message);
    this.name = "AgentActionError";
  }
}

const DECIDED = { approved: "godkendt", rejected: "afvist" } as const;

// Til audit-loggen (og dermed aktivitetsloggen, inbox/agents.ts) og dens beskrivelse.
const SENT: Record<Exclude<AgentActionType, "status_update">, { audit: string; label: string }> = {
  quote_send: { audit: "quote.send_email", label: "tilbudsmail" },
  followup: { audit: "quote.followup", label: "opfølgning" },
  reply_draft: { audit: "agent.reply_sent", label: "svar" },
  reply_to_question: { audit: "agent.reply_sent", label: "svar" },
  payment_reminder: { audit: "agent.payment_reminder_sent", label: "betalingspåmindelse" },
};

async function pendingOrThrow(orgId: string, id: string): Promise<AgentAction> {
  const action = await getAgentAction(orgId, id);
  if (!action) throw new AgentActionError("Handlingen findes ikke.", 404);
  if (action.actionType === "status_update") throw new AgentActionError("En statusopdatering skal ikke godkendes.", 409);
  if (action.status !== "pending_approval") throw new AgentActionError(`Handlingen er allerede ${DECIDED[action.status]}.`, 409);
  return action;
}

// Hvad kortet på Agenter-siden viser: mailen, mailen den svarer på (henvendelse eller kundesvar) og tilbuddets sag og linjeposter.
export async function agentActionViews(orgId: string, actions: AgentAction[]) {
  return Promise.all(
    actions.map(async (action) => {
      const [lead, quote, project] = await Promise.all([
        action.inboxItemId ?? action.relatedIds.lead_id ? getInboxItem(orgId, (action.inboxItemId ?? action.relatedIds.lead_id)!) : Promise.resolve(null),
        action.relatedIds.quote_id ? getQuoteWithItems(orgId, action.relatedIds.quote_id) : Promise.resolve(null),
        action.relatedIds.project_id ? getProject(orgId, action.relatedIds.project_id) : Promise.resolve(null),
      ]);
      return {
        id: action.id,
        type: action.actionType,
        status: action.status,
        createdAt: action.createdAt,
        mail: action.draft,
        error: action.error,
        decided: action.approvedAt
          ? { at: action.approvedAt, by: action.approvedBy }
          : action.rejectedAt
            ? { at: action.rejectedAt, by: action.rejectedBy, reason: action.rejectedReason }
            : null,
        lead: lead ? { id: lead.id, classification: lead.classification, fromName: lead.fromName, fromEmail: lead.fromEmail, subject: lead.subject, preview: lead.bodyPreview, receivedAt: lead.receivedAt } : null,
        project: project ? { id: project.id, title: project.title } : null,
        quote: quote
          ? {
              id: quote.quote.id,
              items: quote.items.map((item) => ({ description: item.description, amount: estimatedLineTotal(item) })),
              totalExclVat: quote.totals.estimatedTotal,
            }
          : null,
      };
    }),
  );
}

export async function approveAgentAction(user: User, orgId: string, id: string) {
  const action = await pendingOrThrow(orgId, id);
  // Tokenet hentes før låsen: uden Outlook-forbindelse forbliver handlingen ventende uden fejl.
  let token: string;
  try {
    token = await refreshTokenIfNeeded(user.email);
  } catch (err) {
    throw new AgentActionError(errorMessage(err), 400);
  }
  if (!(await claimForApproval(orgId, id, user.email))) throw new AgentActionError("Handlingen er allerede godkendt eller afvist.", 409);

  let result: Record<string, unknown>;
  try {
    const quoteId = action.relatedIds.quote_id;
    if ((action.actionType === "quote_send" || action.actionType === "followup") && !quoteId) throw new Error("Handlingen mangler sit tilbud.");
    if (action.actionType === "quote_send") {
      result = await sendQuoteEmail(orgId, token, { quote_id: quoteId!, custom_message: action.draft.body });
    } else if (action.actionType === "followup") {
      result = await sendQuoteFollowup(orgId, token, { quote_id: quoteId!, custom_message: action.draft.body });
    } else {
      await sendMessage(token, sendMessageSchema.parse({ to: [action.draft.to], subject: action.draft.subject, body: action.draft.body }));
      result = { sent: true, message: `${capitalize(SENT[action.actionType as keyof typeof SENT].label)} sendt til ${action.draft.to}`, to: action.draft.to };
    }
  } catch (err) {
    await releaseAfterFailure(orgId, id, errorMessage(err));
    throw err;
  }

  // Kunden har fået svar: henvendelsen eller kundesvaret er håndteret, til kunden skriver igen.
  if ((action.actionType === "reply_draft" || action.actionType === "reply_to_question") && action.inboxItemId) {
    await warnOnFailure(setInboxItemProcessed(orgId, action.inboxItemId, true), `Henvendelse ${action.inboxItemId} kunne ikke markeres som håndteret`, null);
  }
  await logAudit({
    org_id: orgId,
    user_id: user.email,
    connector: "outlook",
    action: SENT[action.actionType as keyof typeof SENT].audit,
    tool_name: "approve_agent_action",
    description: `Godkendte agentens ${SENT[action.actionType as keyof typeof SENT].label} til ${action.draft.to}`,
    input: { agent_action_id: id, quote_id: action.relatedIds.quote_id, project_id: action.relatedIds.project_id },
    output: result,
    confirmed: true,
  });
  return { ...result, actionId: id, status: "approved" as const };
}

export async function rejectAgentActionById(user: User, orgId: string, id: string, reason: string | null) {
  await pendingOrThrow(orgId, id);
  const action = await rejectAgentAction(orgId, id, user.email, reason);
  if (!action) throw new AgentActionError("Handlingen er allerede godkendt eller afvist.", 409);
  await logAudit({
    org_id: orgId,
    user_id: user.email,
    connector: "inbox",
    action: "agent.action_rejected",
    tool_name: "reject_agent_action",
    description: `Afviste agentens ${SENT[action.actionType as keyof typeof SENT].label} til ${action.draft.to}`,
    input: { agent_action_id: id, reason },
    output: { message: `Mail til ${action.draft.to} afvist${reason ? `: ${reason}` : ""}` },
    confirmed: true,
  });
  return { actionId: id, status: "rejected" as const, reason };
}

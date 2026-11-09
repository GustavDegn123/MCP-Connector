import { type AgentAction, claimForApproval, getAgentAction, rejectAgentAction, releaseAfterFailure } from "../../db/agent-actions.js";
import { logAudit } from "../../db/audit.js";
import { getInboxItem, setInboxItemProcessed } from "../../db/inbox.js";
import { getProject } from "../../db/projects.js";
import { estimatedLineTotal } from "../../db/quote-items.js";
import { getQuoteWithItems } from "../../db/quotes.js";
import type { User } from "../../db/users.js";
import { errorMessage, warnOnFailure } from "../../lib/log.js";
import { refreshTokenIfNeeded } from "../microsoft/auth.js";
import { sendMessage, sendMessageSchema } from "../microsoft/mail.js";
import { sendQuoteEmail } from "./quote-email.js";

// Godkendelse af indbakke-agentens forberedte handlinger (jobs/process-lead.ts): "Godkend" sender mailen fra den godkendende
// brugers Outlook (svar-udkastet, eller tilbudsmailen med PDF via sendQuoteEmail), "Afvis" dropper den og logger årsagen.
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

async function pendingOrThrow(orgId: string, id: string): Promise<AgentAction> {
  const action = await getAgentAction(orgId, id);
  if (!action) throw new AgentActionError("Handlingen findes ikke.", 404);
  if (action.status !== "pending_approval") throw new AgentActionError(`Handlingen er allerede ${DECIDED[action.status]}.`, 409);
  return action;
}

// Hvad kortet på Agenter-siden viser: mailen, den oprindelige henvendelse og for tilbud sagen og linjeposterne.
export async function agentActionViews(orgId: string, actions: AgentAction[]) {
  return Promise.all(
    actions.map(async (action) => {
      const [lead, quote, project] = await Promise.all([
        action.relatedIds.lead_id ? getInboxItem(orgId, action.relatedIds.lead_id) : Promise.resolve(null),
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
        lead: lead ? { id: lead.id, fromName: lead.fromName, fromEmail: lead.fromEmail, subject: lead.subject, preview: lead.bodyPreview, receivedAt: lead.receivedAt } : null,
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
    if (action.actionType === "quote_send") {
      if (!action.relatedIds.quote_id) throw new Error("Handlingen mangler sit tilbud.");
      result = await sendQuoteEmail(orgId, token, { quote_id: action.relatedIds.quote_id, custom_message: action.draft.body });
    } else {
      await sendMessage(token, sendMessageSchema.parse({ to: [action.draft.to], subject: action.draft.subject, body: action.draft.body }));
      result = { sent: true, message: `Svar sendt til ${action.draft.to}`, to: action.draft.to };
    }
  } catch (err) {
    await releaseAfterFailure(orgId, id, errorMessage(err));
    throw err;
  }

  // Kunden er bedt om flere oplysninger: henvendelsen er håndteret, til kunden svarer.
  if (action.actionType === "reply_draft" && action.inboxItemId) {
    await warnOnFailure(setInboxItemProcessed(orgId, action.inboxItemId, true), `Henvendelse ${action.inboxItemId} kunne ikke markeres som håndteret`, null);
  }
  await logAudit({
    org_id: orgId,
    user_id: user.email,
    connector: "outlook",
    action: action.actionType === "quote_send" ? "quote.send_email" : "agent.reply_sent",
    tool_name: "approve_agent_action",
    description: `Godkendte agentens ${action.actionType === "quote_send" ? "tilbudsmail" : "svar"} til ${action.draft.to}`,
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
    description: `Afviste agentens ${action.actionType === "quote_send" ? "tilbudsmail" : "svar"} til ${action.draft.to}`,
    input: { agent_action_id: id, reason },
    output: { message: `Mail til ${action.draft.to} afvist${reason ? `: ${reason}` : ""}` },
    confirmed: true,
  });
  return { actionId: id, status: "rejected" as const, reason };
}

import * as z from "zod/v4";
import type { ConnectorTool } from "../../tools/types.js";
import { listInboxItems } from "../../db/inbox.js";
import { resolveOrg } from "../../db/users.js";

// Kundehenvendelser, som indbakke-agenten (jobs/inbox-scan.ts) har fundet i organisationens Outlook-indbakker og
// udtrukket detaljer fra. Kun læsning af inbox_items; filtrerer på brugerens org_id.

export const listInboxLeadsSchema = z.object({
  include_processed: z.boolean().default(false).describe("Medtag også henvendelser, der allerede er behandlet (blevet til en sag eller et tilbud)"),
});

async function listInboxLeads(userId: string, { include_processed }: z.output<typeof listInboxLeadsSchema>): Promise<string> {
  const { orgId } = await resolveOrg(userId, "Indbakken");
  const leads = await listInboxItems(orgId, { classification: "lead", processed: include_processed ? undefined : false });
  if (!leads.length) {
    return include_processed ? "Indbakke-agenten har ikke fundet nogen kundehenvendelser endnu." : "Der er ingen nye kundehenvendelser, der venter på at blive behandlet.";
  }
  return JSON.stringify(
    leads.map((lead) => ({
      id: lead.id,
      received: lead.receivedAt,
      from: lead.fromName ? `${lead.fromName} <${lead.fromEmail ?? ""}>` : lead.fromEmail,
      subject: lead.subject,
      processed: lead.processed,
      projectId: lead.projectId ?? undefined,
      quoteId: lead.quoteId ?? undefined,
      // null, hvis detaljerne ikke kunne udtrækkes; så står henvendelsen i preview.
      details: lead.parsedData,
      preview: lead.parsedData ? undefined : lead.bodyPreview,
    })),
    null,
    2,
  );
}

export const inboxTools: ConnectorTool[] = [
  {
    name: "list_inbox_leads",
    auditAction: "inbox.list_leads",
    description: "Viser nye kundehenvendelser fra indbakken der endnu ikke er behandlet",
    schema: listInboxLeadsSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
    run: (ctx, input) => listInboxLeads(ctx.userId, listInboxLeadsSchema.parse(input)),
  },
];

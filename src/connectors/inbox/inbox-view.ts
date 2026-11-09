import { type InboxItem, leadSchema } from "../../db/inbox.js";
import { getProjects } from "../../db/projects.js";
import { constructionDb } from "../../db/supabase.js";
import { quoteResponseSchema } from "./followups.js";

// Scannede mails til projektdetaljen (GET /api/projects/:id/mails): klassificering, de vigtigste udtrukne detaljer og
// sagen, mailen hører til. En henvendelse er koblet direkte (project_id); et kundesvar via tilbuddet (quote_id → sagen).
// Mailtekst er upålidelig brugerdata: den sendes som tekst, og frontenden viser den aldrig som HTML.

export interface InboxItemView {
  id: string;
  classification: string;
  from: { name: string | null; email: string | null };
  subject: string | null;
  receivedAt: string | null;
  preview: string | null;
  processed: boolean;
  lead: { customerName: string | null; projectType: string | null; address: string | null; description: string | null; urgency: string | null } | null;
  response: { type: string; summary: string; confidence: number } | null;
  quoteId: string | null;
  project: { id: string; title: string; status: string } | null;
}

function view(item: InboxItem, project: InboxItemView["project"]): InboxItemView {
  const lead = item.classification === "lead" && item.parsedData ? leadSchema.safeParse(item.parsedData) : null;
  const response = item.classification === "quote_response" && item.parsedData ? quoteResponseSchema.safeParse(item.parsedData) : null;
  return {
    id: item.id,
    classification: item.classification,
    from: { name: item.fromName, email: item.fromEmail },
    subject: item.subject,
    receivedAt: item.receivedAt ?? item.createdAt,
    preview: item.bodyPreview,
    processed: item.processed,
    lead: lead?.success
      ? { customerName: lead.data.customer_name, projectType: lead.data.project_type, address: lead.data.address, description: lead.data.description, urgency: lead.data.urgency }
      : null,
    response: response?.success ? { type: response.data.response_type, summary: response.data.summary, confidence: response.data.confidence } : null,
    quoteId: item.quoteId,
    project,
  };
}

// Sagen for hver mail, slået op i organisationen (tilbud → sag), og titlen til linket.
export async function inboxItemViews(orgId: string, items: InboxItem[]): Promise<InboxItemView[]> {
  const quoteIds = [...new Set(items.filter((i) => !i.projectId && i.quoteId).map((i) => i.quoteId!))];
  const quoteProjects = new Map<string, string>();
  if (quoteIds.length) {
    const { data, error } = await constructionDb().from("quotes").select("id, project_id").eq("org_id", orgId).in("id", quoteIds);
    if (error) throw new Error(`Kunne ikke hente tilbud: ${error.message}`);
    for (const q of data ?? []) quoteProjects.set(q.id as string, q.project_id as string);
  }
  const projectIdOf = (i: InboxItem) => i.projectId ?? (i.quoteId ? quoteProjects.get(i.quoteId) : undefined) ?? null;
  const wanted = new Set(items.map(projectIdOf).filter((id): id is string => Boolean(id)));
  const projects = new Map((wanted.size ? await getProjects(orgId) : []).filter((p) => wanted.has(p.id)).map((p) => [p.id, p]));
  return items.map((item) => {
    const project = projects.get(projectIdOf(item) ?? "");
    return view(item, project ? { id: project.id, title: project.title, status: project.status } : null);
  });
}

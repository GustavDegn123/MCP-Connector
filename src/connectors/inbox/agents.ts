import type { AgentAction, AgentActionType } from "../../db/agent-actions.js";
import type { SyncJob } from "../../db/sync.js";

// Tekster om salgsagentens kørsler (jobs/inbox-scan.ts) til Agenter-siden (connectors/agents/agents-page.ts): opsummeringen af en
// planlagt kørsel i aktivitetsloggen og svaret på "Kør nu".

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

// "Scannede 3 mails, fandt 1 lead, forberedte 1 tilbud og 1 opfølgning" ud fra jobbet og det, der blev gemt i dets tidsvindue.
export function runSummary(job: SyncJob, items: { classification: string; createdAt: string }[], actions: AgentAction[]): string {
  if (job.status === "running") return "Kører…";
  const start = job.startedAt ?? job.createdAt;
  const end = job.completedAt ?? new Date().toISOString();
  const within = (at: string) => at >= start && at <= end;
  const leads = items.filter((i) => i.classification === "lead" && within(i.createdAt)).length;
  const made = actions.filter((a) => within(a.createdAt));
  const count = (...types: AgentActionType[]) => made.filter((a) => types.includes(a.actionType)).length;
  const prepared = [
    [count("quote_send"), "tilbud", "tilbud"],
    [count("reply_draft", "reply_to_question"), "svar", "svar"],
    [count("followup"), "opfølgning", "opfølgninger"],
    [count("payment_reminder"), "betalingspåmindelse", "betalingspåmindelser"],
  ]
    .filter(([n]) => (n as number) > 0)
    .map(([n, one, many]) => plural(n as number, one as string, many as string));
  const statuses = count("status_update");

  const parts: string[] = [];
  if (job.recordsSynced) parts.push(`Scannede ${plural(job.recordsSynced, "mail", "mails")}`, `fandt ${plural(leads, "lead", "leads")}`);
  if (prepared.length) parts.push(`forberedte ${prepared.length > 1 ? `${prepared.slice(0, -1).join(", ")} og ${prepared.at(-1)}` : prepared[0]}`);
  if (statuses) parts.push(`${plural(statuses, "statusopdatering", "statusopdateringer")}`);
  if (job.status === "failed") return parts.length ? `${parts.join(", ")}, men nogle mails fejlede` : "Kørslen fejlede";
  if (!parts.length) return "Ingen nye mails";
  const text = parts.join(", ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// Tekst til "Kør nu"-svaret for salgsagenten: hvad hvert trin nåede.
export function manualScanSummary(result: {
  scanned: number;
  leads: number;
  failed: number;
  quotes_drafted?: number;
  replies_drafted?: number;
  answers_drafted?: number;
  quotes_accepted?: number;
  quotes_rejected?: number;
  followups_drafted?: number;
  quotes_lost?: number;
  reminders_drafted?: number;
}): string {
  const parts: string[] = [];
  if (result.scanned || result.failed) parts.push(`Scannede ${plural(result.scanned, "mail", "mails")}`, `fandt ${plural(result.leads, "lead", "leads")}`);
  const replies = (result.replies_drafted ?? 0) + (result.answers_drafted ?? 0);
  if (result.quotes_drafted) parts.push(`forberedte ${plural(result.quotes_drafted, "tilbud", "tilbud")}`);
  if (replies) parts.push(`skrev ${plural(replies, "svar", "svar")}`);
  if (result.quotes_accepted) parts.push(`${plural(result.quotes_accepted, "tilbud", "tilbud")} accepteret`);
  if (result.quotes_rejected) parts.push(`${plural(result.quotes_rejected, "tilbud", "tilbud")} afvist`);
  if (result.followups_drafted) parts.push(`skrev ${plural(result.followups_drafted, "opfølgning", "opfølgninger")}`);
  if (result.quotes_lost) parts.push(`${plural(result.quotes_lost, "tilbud", "tilbud")} markeret som tabt`);
  if (result.reminders_drafted) parts.push(`skrev ${plural(result.reminders_drafted, "betalingspåmindelse", "betalingspåmindelser")}`);
  if (result.failed) parts.push(`${plural(result.failed, "mail", "mails")} fejlede`);
  if (!parts.length) return "Ingen nye mails og intet at følge op på";
  const text = parts.join(", ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

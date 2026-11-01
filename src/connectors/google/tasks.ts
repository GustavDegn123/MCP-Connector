import * as z from "zod/v4";
import { google } from "googleapis";
import type { ConnectorTool } from "../../tools/types.js";
import { type GoogleAuth, createGoogleClient, refreshGoogleTokenIfNeeded } from "./auth.js";
import { defineGoogleTool } from "./define.js";
import { formatGraphTime } from "../../lib/format.js";
import { personalConnectorBlocked } from "../../db/users.js";
import { preview } from "./calendar.js";
import { logWarning } from "../../lib/log.js";

export const listGoogleTaskListsSchema = z.object({});

export const listGoogleTasksSchema = z.object({
  taskListId: z.string().min(1).max(200).describe("Liste-id fra list_google_task_lists"),
  showCompleted: z.boolean().default(false).describe("Vis også fuldførte opgaver"),
});

export const createGoogleTaskSchema = z.object({
  taskListId: z.string().min(1).max(200).describe("Liste-id fra list_google_task_lists"),
  title: z.string().min(1).max(1024).describe("Opgavens titel"),
  notes: z.string().max(8000).optional().describe("Noter"),
  due: z.iso.date().optional().describe("Deadline som ISO-dato, fx 2026-10-15"),
});

// --- Google Tasks ---

export async function listGoogleTaskLists(auth: GoogleAuth): Promise<string> {
  const { data } = await google.tasks({ version: "v1", auth }).tasklists.list({ maxResults: 100 });
  return JSON.stringify((data.items ?? []).map((l) => ({ id: l.id, name: l.title, updated: formatGraphTime(l.updated ?? undefined) })), null, 2);
}

export async function listGoogleTasks(auth: GoogleAuth, { taskListId, showCompleted }: z.output<typeof listGoogleTasksSchema>): Promise<string> {
  const { data } = await google.tasks({ version: "v1", auth }).tasks.list({
    tasklist: taskListId,
    showCompleted,
    // Fuldførte opgaver bliver "skjulte", når de ryddes; de skal med, når brugeren beder om fuldførte.
    showHidden: showCompleted,
    maxResults: 100,
  });
  const tasks = data.items ?? [];
  if (tasks.length === 0) return showCompleted ? "Listen er tom." : "Ingen åbne opgaver i listen.";
  return JSON.stringify(
    tasks.map((t) => ({
      id: t.id,
      title: t.title,
      status: t.status === "completed" ? "fuldført" : "åben",
      due: t.due?.slice(0, 10),
      notes: preview(t.notes, 200),
      completed: t.completed ? formatGraphTime(t.completed) : undefined,
    })),
    null,
    2,
  );
}

export async function createGoogleTask(auth: GoogleAuth, args: z.output<typeof createGoogleTaskSchema>): Promise<string> {
  const { data: t } = await google.tasks({ version: "v1", auth }).tasks.insert({
    tasklist: args.taskListId,
    // Google Tasks gemmer kun datoen; tidspunktet ignoreres.
    requestBody: { title: args.title, notes: args.notes, due: args.due ? `${args.due}T00:00:00.000Z` : undefined },
  });
  return JSON.stringify({ status: "Opgaven er oprettet", id: t.id, title: t.title, due: t.due?.slice(0, 10) }, null, 2);
}

// Til bekræftelsesboksen; undefined hvis Google ikke er forbundet eller opslaget fejler.
export async function googleTaskListTitle(userId: string, taskListId: string): Promise<string | undefined> {
  try {
    if (await personalConnectorBlocked(userId, "google")) return undefined;
    const auth = createGoogleClient(await refreshGoogleTokenIfNeeded(userId));
    const { data } = await google.tasks({ version: "v1", auth }).tasklists.get({ tasklist: taskListId });
    return data.title ?? undefined;
  } catch (err) {
    logWarning("Google Tasks: listenavn til bekræftelseskortet kunne ikke hentes", err);
    return undefined;
  }
}

export const googleTasksTools: ConnectorTool[] = [
  defineGoogleTool({
    name: "list_google_task_lists",
    description: "Viser Google Tasks opgavelister",
    schema: listGoogleTaskListsSchema,
    annotations: { readOnlyHint: true },
    run: listGoogleTaskLists,
  }),
  defineGoogleTool({
    name: "list_google_tasks",
    description: "Viser opgaver i en Google Tasks liste",
    schema: listGoogleTasksSchema,
    annotations: { readOnlyHint: true },
    run: listGoogleTasks,
  }),
  defineGoogleTool({
    name: "create_google_task",
    auditAction: "task.create",
    description: "Opretter en Google Tasks opgave",
    schema: createGoogleTaskSchema,
    annotations: { destructiveHint: false, openWorldHint: true },
    run: createGoogleTask,
  }),
];

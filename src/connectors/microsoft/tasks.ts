import * as z from "zod/v4";
import type { ConnectorTool } from "../../tools/types.js";
import { DEFAULT_TIME_ZONE, htmlToText } from "../../lib/format.js";
import { createGraphClient } from "./auth.js";
import { defineTool } from "./define.js";
import { logWarning } from "../../lib/log.js";

export const listTaskListsSchema = z.object({});

export const listTasksSchema = z.object({
  listId: z.string().min(1).describe("Liste-id fra list_task_lists"),
  status: z.enum(["all", "notStarted", "inProgress", "completed"]).default("all").describe("Filtrer på status"),
});

export const createTaskSchema = z.object({
  listId: z.string().min(1).describe("Liste-id fra list_task_lists"),
  title: z.string().min(1).max(400).describe("Opgavens titel"),
  dueDate: z.iso.date().optional().describe("Deadline som ISO-dato, fx 2026-10-15"),
  importance: z.enum(["low", "normal", "high"]).optional().describe("Vigtighed"),
  body: z.string().max(20_000).optional().describe("Noter til opgaven"),
});

export const completeTaskSchema = z.object({
  listId: z.string().min(1).describe("Liste-id fra list_task_lists"),
  taskId: z.string().min(1).describe("Opgave-id fra list_tasks"),
});

// --- To Do ---

const MAX_TASKS = 100;
const taskUrl = (listId: string, taskId?: string) =>
  `/me/todo/lists/${encodeURIComponent(listId)}/tasks${taskId ? `/${encodeURIComponent(taskId)}` : ""}`;

export async function listTaskLists(accessToken: string): Promise<string> {
  const res = await createGraphClient(accessToken).api("/me/todo/lists").select("id,displayName,wellknownListName").get();
  return JSON.stringify(
    (res.value ?? []).map((l: any) => ({ id: l.id, name: l.displayName, default: l.wellknownListName === "defaultList" || undefined })),
    null,
    2,
  );
}

export async function listTasks(accessToken: string, { listId, status }: z.output<typeof listTasksSchema>): Promise<string> {
  let request = createGraphClient(accessToken)
    .api(taskUrl(listId))
    .select("id,title,status,importance,dueDateTime,body")
    .top(MAX_TASKS);
  if (status !== "all") request = request.filter(`status eq '${status}'`);
  const res = await request.get();

  return JSON.stringify(
    (res.value ?? []).map((t: any) => {
      const body = (t.body?.contentType === "html" ? htmlToText(t.body.content ?? "") : t.body?.content ?? "").trim();
      return {
        id: t.id,
        title: t.title,
        status: t.status,
        importance: t.importance,
        due: t.dueDateTime?.dateTime?.slice(0, 10),
        preview: body ? (body.length > 200 ? `${body.slice(0, 200)}…` : body) : undefined,
      };
    }),
    null,
    2,
  );
}

export async function createTask(accessToken: string, args: z.output<typeof createTaskSchema>): Promise<string> {
  const t = await createGraphClient(accessToken)
    .api(taskUrl(args.listId))
    .post({
      title: args.title,
      ...(args.importance && { importance: args.importance }),
      ...(args.dueDate && { dueDateTime: { dateTime: `${args.dueDate}T00:00:00`, timeZone: DEFAULT_TIME_ZONE } }),
      ...(args.body && { body: { content: args.body, contentType: "text" } }),
    });
  return JSON.stringify(
    { status: "Opgaven er oprettet", id: t.id, title: t.title, importance: t.importance, due: t.dueDateTime?.dateTime?.slice(0, 10) },
    null,
    2,
  );
}

export async function completeTask(accessToken: string, { listId, taskId }: z.output<typeof completeTaskSchema>): Promise<string> {
  const t = await createGraphClient(accessToken).api(taskUrl(listId, taskId)).patch({ status: "completed" });
  return JSON.stringify({ status: "Opgaven er markeret som fuldført", id: t.id, title: t.title }, null, 2);
}

// Navne til bekræftelsesboksen; undefined hvis opslaget fejler (boksen viser så id'et).
export async function taskListName(accessToken: string, listId: string): Promise<string | undefined> {
  try {
    const l = await createGraphClient(accessToken).api(`/me/todo/lists/${encodeURIComponent(listId)}`).select("displayName").get();
    return l.displayName;
  } catch (err) {
    logWarning("Microsoft To Do: navn til bekræftelseskortet kunne ikke hentes", err);
    return undefined;
  }
}

export async function taskTitle(accessToken: string, listId: string, taskId: string): Promise<string | undefined> {
  try {
    const t = await createGraphClient(accessToken).api(taskUrl(listId, taskId)).select("title").get();
    return t.title;
  } catch (err) {
    logWarning("Microsoft To Do: navn til bekræftelseskortet kunne ikke hentes", err);
    return undefined;
  }
}

export const tasksTools: ConnectorTool[] = [
  defineTool({
    name: "list_task_lists",
    description: "Viser brugerens Microsoft To Do-opgavelister",
    schema: listTaskListsSchema,
    annotations: { readOnlyHint: true },
    run: listTaskLists,
  }),
  defineTool({
    name: "list_tasks",
    description: "Viser opgaver i en To Do-liste",
    schema: listTasksSchema,
    annotations: { readOnlyHint: true },
    run: listTasks,
  }),
  defineTool({
    name: "create_task",
    auditAction: "task.create",
    description: "Opretter en ny opgave i en To Do-liste",
    schema: createTaskSchema,
    annotations: { destructiveHint: false, openWorldHint: true },
    run: createTask,
  }),
  defineTool({
    name: "complete_task",
    auditAction: "task.complete",
    description: "Markerer en To Do-opgave som fuldført",
    schema: completeTaskSchema,
    annotations: { destructiveHint: false },
    run: completeTask,
  }),
];

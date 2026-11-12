// Chat-routes: ny besked (/api/chat), svar på et bekræftelseskort (/api/chat/confirm) og hurtighandlinger (/api/chat/action).
import { randomUUID } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import { Router } from "express";
import {
  artifactSink,
  cachedEconomicOverview,
  chatSettings,
  CONFIRM_TOOL_NAMES,
  CONFIRM_TOOLS,
  generateTitle,
  isPaused,
  overviewContext,
  requestConfirmation,
  runTool,
  streamConversation,
  streamTurn,
  toolDone,
  turnMeta,
  withStoredMeta,
  WAITING_PLACEHOLDER,
} from "./chat-tools.js";
import { attachToConversation, fileContext } from "./chat-upload.js";
import * as z from "zod/v4";
import {
  createConversation,
  getConversation,
  renameConversation,
  titleFromMessages,
  DEFAULT_TITLE,
  setConversationEconomicOverview,
  updateConversation,
  type StoredMessage,
} from "../db/conversations.js";
import { getUpload } from "../connectors/files/analysis.js";
import { requireSession } from "../auth/session.js";
import { getEconomicOverview } from "../connectors/economic/overview.js";
import type { User } from "../db/users.js";
import { ACTION_TOOLS } from "../tools/quick-actions.js";
import { artifactContext } from "../tools/artifacts.js";
import { attachArtifacts } from "../db/artifacts.js";
import { warnOnFailure } from "../lib/log.js";


const MAX_MESSAGES = 500;

const chatRequestSchema = z.object({
  conversationId: z.uuid().optional(),
  fileId: z.uuid().optional(),
  messages: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        content: z.string().min(1).max(50_000),
      }),
    )
    .min(1)
    .max(MAX_MESSAGES)
    .refine((messages) => messages[0]?.role === "user", "Første besked skal være fra brugeren"),
});

// Samtalen indeholder tool_use/tool_result-blokke her; Anthropic validerer selve blokkene.
const confirmRequestSchema = z.object({
  confirmed: z.boolean(),
  conversationId: z.uuid().optional(),
  messages: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        content: z.union([z.string(), z.array(z.looseObject({ type: z.string() }))]),
      }),
    )
    .min(2)
    .max(MAX_MESSAGES * 2)
    .refine((messages) => messages.at(-1)?.role === "assistant", "Sidste besked skal være Claudes tool-kald"),
  pendingTool: z.object({
    id: z.string().min(1),
    name: z.enum(CONFIRM_TOOL_NAMES),
    input: z.unknown(),
  }),
  // Resultater af andre tools fra samme runde; de skal med i samme user-besked som det bekræftede tools resultat.
  toolResults: z
    .array(z.looseObject({ type: z.literal("tool_result"), tool_use_id: z.string() }))
    .max(20)
    .default([]),
});



export const chatRoutesRouter = Router();

chatRoutesRouter.post("/api/chat", requireSession, async (req, res) => {
  const parsed = chatRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: z.prettifyError(parsed.error) });
    return;
  }

  const userId = res.locals.userId as string;
  const { conversationId, fileId } = parsed.data;
  const previous = conversationId ? await warnOnFailure(getConversation(conversationId, userId), "Kunne ikke hente samtalen", null) : null;
  if (conversationId && !previous) {
    res.status(404).json({ error: "Samtalen findes ikke." });
    return;
  }
  const file = fileId ? getUpload(fileId, userId) : undefined;
  if (fileId && !file) {
    res.status(400).json({ error: "Den vedhæftede fil er udløbet eller findes ikke. Upload den igen." });
    return;
  }

  const history: StoredMessage[] = parsed.data.messages;
  const messages: Anthropic.MessageParam[] = [...history];
  // Kun den allerførste besked i en ny samtale henter friske tal; senere beskeder bruger det gemte overblik.
  const isFirstMessage = !conversationId && history.length === 1;
  let economicOverview: string | null = null;
  const user = res.locals.user as User;
  const sink = artifactSink(user, conversationId);
  await streamTurn(
    res,
    userId,
    "/api/chat",
    async (send, ctx, signal) => {
      const [settings, overview, artifactsContext] = await Promise.all([
        chatSettings(user),
        isFirstMessage ? getEconomicOverview(userId) : cachedEconomicOverview(userId, conversationId),
        artifactContext(conversationId, user.id),
      ]);
      economicOverview = overview;
      const context = overviewContext(overview) + fileContext(userId, conversationId, file) + artifactsContext;
      await streamConversation(send, ctx, messages, signal, settings, context, sink);
    },
    async (turn) => {
      const reply = turn.text.trim() || (isPaused(turn) ? WAITING_PLACEHOLDER : "(tomt svar)");
      const stored = [...withStoredMeta(history, previous?.messages), { role: "assistant" as const, content: reply, ...turnMeta(turn) }];
      // Ny samtale oprettes først, når der er noget at gemme – så tomme samtaler ikke fylder listen.
      const id = conversationId ?? (await createConversation(userId));
      if (file) attachToConversation(id, file.id);
      if (!conversationId) {
        await attachArtifacts(sink.created.map((a) => a.id), id, user.id).catch((err) =>
          console.error("Kunne ikke knytte artefakter til samtalen:", err instanceof Error ? err.message : err),
        );
      }
      if (isFirstMessage && economicOverview) {
        await setConversationEconomicOverview(id, userId, economicOverview).catch((err) =>
          console.error("Kunne ikke gemme e-conomic-overblik:", err instanceof Error ? err.message : err),
        );
      }
      return updateConversation(id, userId, stored);
    },
    // Første svar i en ny samtale: erstat den midlertidige titel med en AI-genereret.
    async (turn, conversation, send) => {
      const userMessages = history.filter((m) => m.role === "user");
      if (userMessages.length !== 1 || !turn.text.trim()) return;
      // Kun mens titlen stadig er den midlertidige: en AI-titel eller en manuel omdøbning
      // overskrives ikke, fx når første besked regenereres eller redigeres.
      if (conversation.title !== titleFromMessages(history) && conversation.title !== DEFAULT_TITLE) return;
      const title = await generateTitle(userMessages[0].content, turn.text.trim(), { userEmail: user.email, orgId: user.orgId });
      if (!title) return;
      const renamed = await renameConversation(conversation.id, userId, title).catch((err) => {
        console.error("Kunne ikke gemme samtaletitel:", err);
        return null;
      });
      if (renamed) send({ type: "title", id: renamed.id, title: renamed.title });
    },
  );
});

chatRoutesRouter.post("/api/chat/confirm", requireSession, async (req, res) => {
  const parsed = confirmRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: z.prettifyError(parsed.error) });
    return;
  }

  const userId = res.locals.userId as string;
  const { confirmed, conversationId, pendingTool, toolResults } = parsed.data;
  const messages = parsed.data.messages as Anthropic.MessageParam[];

  await streamTurn(
    res,
    userId,
    "/api/chat/confirm",
    async (send, ctx, signal) => {
      // Hentes før handlingen, så et fejlet opslag ikke giver en fejl efter fx en sendt mail.
      const settings = await chatSettings(res.locals.user as User);
      let result: Anthropic.ToolResultBlockParam;
      if (confirmed) {
        send({ type: "tool_start", tool: pendingTool.name });
        // Kun dette kald er godkendt af brugeren; efterfølgende tool-kald i samme tur er det ikke.
        result = await runTool({ ...ctx, confirmed: true }, settings.orgId, pendingTool);
        send({ type: "tool_result", tool: pendingTool.name });
        send(toolDone(pendingTool, result));
      } else {
        result = { type: "tool_result", tool_use_id: pendingTool.id, content: CONFIRM_TOOLS[pendingTool.name].cancelled };
      }

      messages.push({ role: "user", content: [...(toolResults as Anthropic.ToolResultBlockParam[]), result] });
      const user = res.locals.user as User;
      const [overview, artifactsContext] = await Promise.all([cachedEconomicOverview(userId, conversationId), artifactContext(conversationId, user.id)]);
      await streamConversation(send, ctx, messages, signal, settings, overviewContext(overview) + fileContext(userId, conversationId) + artifactsContext, artifactSink(user, conversationId));
    },
    async (turn) => {
      if (!conversationId) return null;
      const conversation = await getConversation(conversationId, userId);
      if (!conversation) return null;

      // Svaret fortsætter det gemte assistent-svar: tekst før boksen, note om valget, tekst efter.
      const stored = [...conversation.messages];
      const last = stored.at(-1);
      const before = last?.role === "assistant" && last.content !== WAITING_PLACEHOLDER ? last.content : "";
      const note = CONFIRM_TOOLS[pendingTool.name].notes[confirmed ? 0 : 1];
      const after = turn.text.trim() || (isPaused(turn) ? WAITING_PLACEHOLDER : "");
      const content = [before, note, after].filter(Boolean).join("\n\n");
      if (last?.role === "assistant") stored[stored.length - 1] = { role: "assistant", content, ...turnMeta(turn, last) };
      else stored.push({ role: "assistant", content, ...turnMeta(turn) });
      return updateConversation(conversationId, userId, stored);
    },
  );
});

// Hurtighandling fra en knap under et svar (fx "Send rykker"): toolet kaldes direkte uden at gå via Claude,
// men viser samme bekræftelseskort som når Claude kalder det. Efter bekræftelsen fortsætter /api/chat/confirm som normalt.
const actionRequestSchema = z.object({
  conversationId: z.uuid().optional(),
  messages: chatRequestSchema.shape.messages,
  label: z.string().trim().min(1).max(200),
  action: z.object({ tool: z.enum(ACTION_TOOLS), input: z.record(z.string(), z.unknown()) }),
});

chatRoutesRouter.post("/api/chat/action", requireSession, async (req, res) => {
  const parsed = actionRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: z.prettifyError(parsed.error) });
    return;
  }

  const userId = res.locals.userId as string;
  const { conversationId, label, action } = parsed.data;
  const previous = conversationId ? await warnOnFailure(getConversation(conversationId, userId), "Kunne ikke hente samtalen", null) : null;
  if (conversationId && !previous) {
    res.status(404).json({ error: "Samtalen findes ikke." });
    return;
  }

  // Knappens tekst bliver brugerens besked, og tool-kaldet lægges ind som Claudes svar, så samtalen er gyldig for /api/chat/confirm.
  const history: StoredMessage[] = parsed.data.messages;
  const messages: Anthropic.MessageParam[] = [
    ...history,
    { role: "user", content: label },
    { role: "assistant", content: [{ type: "tool_use", id: `toolu_action_${randomUUID().replace(/-/g, "")}`, name: action.tool, input: action.input }] },
  ];
  const toolUse = (messages.at(-1)!.content as Anthropic.ToolUseBlockParam[])[0];

  await streamTurn(
    res,
    userId,
    "/api/chat/action",
    async (send, ctx, signal) => {
      const toolResults: Anthropic.ToolResultBlockParam[] = [];
      if (await requestConfirmation(send, ctx, { id: toolUse.id, name: action.tool, input: action.input }, messages, toolResults)) return;
      // Intet at bekræfte (fx ingen forfaldne fakturaer): Claude forklarer resultatet.
      messages.push({ role: "user", content: toolResults });
      const user = res.locals.user as User;
      const [settings, overview, artifactsContext] = await Promise.all([chatSettings(user), cachedEconomicOverview(userId, conversationId), artifactContext(conversationId, user.id)]);
      await streamConversation(send, ctx, messages, signal, settings, overviewContext(overview) + fileContext(userId, conversationId) + artifactsContext, artifactSink(user, conversationId));
    },
    async (turn) => {
      const reply = turn.text.trim() || (isPaused(turn) ? WAITING_PLACEHOLDER : "(tomt svar)");
      const stored: StoredMessage[] = [
        ...withStoredMeta(history, previous?.messages),
        { role: "user", content: label },
        { role: "assistant", content: reply, ...turnMeta(turn) },
      ];
      return updateConversation(conversationId ?? (await createConversation(userId)), userId, stored);
    },
  );
});

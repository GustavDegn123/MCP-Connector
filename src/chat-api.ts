import Anthropic from "@anthropic-ai/sdk";
import { Router } from "express";
import * as z from "zod/v4";
import { refreshTokenIfNeeded } from "./graph.js";
import { requireSession } from "./session.js";
import { outlookTools } from "./tools.js";

const MODEL = "claude-haiku-4-5-20251001";
const MAX_TOKENS = 4096;
const MAX_ITERATIONS = 5;
const SYSTEM_PROMPT =
  "Du er en hjælpsom AI-assistent med adgang til brugerens Outlook. Svar på dansk medmindre brugeren skriver på et andet sprog.";

const chatRequestSchema = z.object({
  messages: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        content: z.string().min(1).max(50_000),
      }),
    )
    .min(1)
    .max(100)
    .refine((messages) => messages[0]?.role === "user", "Første besked skal være fra brugeren"),
});

// Anthropic-tooldefinitioner genereres fra de samme zod-schemas som MCP-serveren bruger.
const tools: Anthropic.Tool[] = outlookTools.map((tool) => {
  const { $schema: _ignored, ...inputSchema } = z.toJSONSchema(tool.schema, { io: "input" });
  return {
    name: tool.name,
    description: tool.description,
    input_schema: inputSchema as Anthropic.Tool.InputSchema,
  };
});

let client: Anthropic | undefined;

// Oprettes først ved brug, så serveren kan starte uden ANTHROPIC_API_KEY.
function anthropic(): Anthropic {
  if (!process.env.ANTHROPIC_API_KEY) throw new Error("ANTHROPIC_API_KEY env var mangler");
  client ??= new Anthropic();
  return client;
}

async function runTool(accessToken: string, block: Anthropic.ToolUseBlock): Promise<Anthropic.ToolResultBlockParam> {
  const tool = outlookTools.find((t) => t.name === block.name);
  if (!tool) {
    return { type: "tool_result", tool_use_id: block.id, content: `Ukendt tool: ${block.name}`, is_error: true };
  }

  try {
    return { type: "tool_result", tool_use_id: block.id, content: await tool.run(accessToken, block.input) };
  } catch (err) {
    // Fejl (ugyldigt input, Graph-fejl) sendes tilbage til Claude, så den kan rette sig selv.
    const message = err instanceof z.ZodError ? z.prettifyError(err) : err instanceof Error ? err.message : String(err);
    return { type: "tool_result", tool_use_id: block.id, content: message, is_error: true };
  }
}

function textOf(response: Anthropic.Message): string {
  return response.content
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("\n\n")
    .trim();
}

export const chatRouter = Router();

chatRouter.post("/api/chat", requireSession, async (req, res) => {
  const parsed = chatRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: z.prettifyError(parsed.error) });
    return;
  }

  const userId = res.locals.userId as string;
  const messages: Anthropic.MessageParam[] = [...parsed.data.messages];

  try {
    const accessToken = await refreshTokenIfNeeded(userId);

    for (let i = 0; i < MAX_ITERATIONS; i++) {
      const response = await anthropic().messages.create({
        model: MODEL,
        max_tokens: MAX_TOKENS,
        system: SYSTEM_PROMPT,
        tools,
        messages,
      });

      if (response.stop_reason === "refusal") {
        res.json({ content: textOf(response) || "Jeg kan desværre ikke hjælpe med den forespørgsel." });
        return;
      }

      const toolUses = response.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
      if (response.stop_reason !== "tool_use" || toolUses.length === 0) {
        res.json({ content: textOf(response) });
        return;
      }

      // Alle tool_results skal tilbage i én samlet user-besked.
      messages.push({ role: "assistant", content: response.content });
      const results = await Promise.all(toolUses.map((block) => runTool(accessToken, block)));
      messages.push({ role: "user", content: results });
    }

    res.status(500).json({ error: `Stoppede efter ${MAX_ITERATIONS} runder tool-kald uden et endeligt svar. Prøv at omformulere spørgsmålet.` });
  } catch (err) {
    console.error("Fejl i /api/chat:", err);

    if (err instanceof Anthropic.RateLimitError) {
      res.status(429).json({ error: "AI-tjenesten er overbelastet lige nu. Prøv igen om lidt." });
    } else if (err instanceof Anthropic.APIError) {
      res.status(502).json({ error: `Fejl fra AI-tjenesten (${err.status ?? "ukendt"}).` });
    } else if (err instanceof Error && err.message.startsWith("Ingen Outlook-tokens")) {
      res.status(401).json({ error: "Din Outlook-forbindelse mangler. Log ind igen." });
    } else {
      res.status(500).json({ error: "Der skete en uventet fejl." });
    }
  }
});

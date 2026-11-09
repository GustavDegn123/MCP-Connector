import { Router } from "express";
import * as z from "zod/v4";
import { requireSession } from "../auth/session.js";
import { refreshTokenIfNeeded } from "../connectors/microsoft/auth.js";
import { collectEverywhere, DINERO_STATUS_NAMES, formatEventStart, searchEverywhereSchema, SYSTEM_NAMES, type Results } from "../connectors/cross-system/tools.js";
import { formatDkk, formatEconomicDate } from "../connectors/economic/customer-summary.js";
import type { ToolContext } from "../tools/types.js";

// Dokumenter-modulet: samme søgning som search_everywhere-toolet, men som strukturerede resultater til kort i UI'et.

export const searchRouter = Router();

const searchRequestSchema = z.object({
  query: z.string().trim().min(1).max(200),
  timeframe: searchEverywhereSchema.shape.timeframe,
});

type Kind = "customer" | "invoice" | "mail" | "event" | "file" | "contact" | "slack";

interface SearchItem {
  kind: Kind;
  title: string;
  // Visningsnavn ("Outlook", "OneDrive") og connector-nøglen til logoet ("outlook").
  source: string;
  connector: string;
  snippet?: string;
  date?: string;
  // Kun https-links; uden link kan UI'et spørge i chatten i stedet.
  url?: string;
}

const httpsOnly = (url: string | undefined) => (url && /^https:\/\//i.test(url) ? url : undefined);
// Kilderne fra search_everywhere: "Outlook"/"OneDrive" er Microsoft 365, "Gmail"/"Drive"/"Google" er Google Workspace.
const connectorOf = (source: string) => (source === "Outlook" || source === "OneDrive" ? "outlook" : "google");
const fileSourceName = (source: string) => (source === "Drive" ? "Google Drive" : source);

function toItems(results: Results): SearchItem[] {
  const items: SearchItem[] = [];
  for (const s of results.economic?.summaries ?? []) {
    const parts = [`Udestående ${formatDkk(s.unpaidSum)} DKK`];
    if (s.overdueCount) parts.push(`${s.overdueCount} forfaldne`);
    if (s.assessment) parts.push(s.assessment);
    items.push({
      kind: "customer",
      title: `${s.customer.name} (kunde #${s.customer.customerNumber})`,
      source: "e-conomic",
      connector: "economic",
      snippet: s.latestInvoice ? parts.join(" · ") : "Ny kunde, ingen faktureringshistorik endnu.",
      date: s.latestInvoice ? formatEconomicDate(s.latestInvoice.date) : undefined,
    });
  }
  for (const name of results.economic?.otherMatches ?? []) {
    items.push({ kind: "customer", title: name, source: "e-conomic", connector: "economic" });
  }
  for (const c of results.dinero?.contacts ?? []) {
    items.push({ kind: "customer", title: c.name, source: "Dinero", connector: "dinero", snippet: [c.email, c.city].filter(Boolean).join(" · ") || undefined });
  }
  for (const i of results.dinero?.invoices ?? []) {
    const amount = typeof i.total === "number" ? `${formatDkk(i.total)} ${i.currency || "DKK"}` : null;
    items.push({
      kind: "invoice",
      title: [i.number ? `Faktura ${i.number}` : "Fakturakladde", i.contact].filter(Boolean).join(" · "),
      source: "Dinero",
      connector: "dinero",
      snippet: [amount, i.status ? DINERO_STATUS_NAMES[i.status] ?? i.status : null, i.description].filter(Boolean).join(" · ") || undefined,
      date: i.date,
    });
  }
  for (const f of results.files) {
    items.push({ kind: "file", title: f.name, source: fileSourceName(f.source), connector: connectorOf(f.source), snippet: f.folder ? "Mappe" : undefined, date: f.modified, url: httpsOnly(f.url) });
  }
  for (const m of results.emails) {
    items.push({ kind: "mail", title: m.subject, source: m.source, connector: connectorOf(m.source), snippet: [m.from && `Fra ${m.from}`, m.preview].filter(Boolean).join(" — "), date: m.date, url: httpsOnly(m.url) });
  }
  for (const e of results.events) {
    items.push({ kind: "event", title: e.title, source: e.source === "Google" ? "Google Kalender" : "Outlook-kalender", connector: connectorOf(e.source), date: e.start ? formatEventStart(e) : undefined });
  }
  for (const c of results.contacts) {
    items.push({ kind: "contact", title: c.name ?? c.email ?? "(uden navn)", source: c.source === "Google" ? "Google-kontakter" : "Outlook-kontakter", connector: connectorOf(c.source), snippet: [c.email, c.company].filter(Boolean).join(" · ") });
  }
  for (const m of results.slack) {
    items.push({ kind: "slack", title: m.channel ? `#${m.channel.replace(/^#/, "")}` : "Slack-besked", source: "Slack", connector: "slack", snippet: m.text, date: m.time, url: httpsOnly(m.url) });
  }
  return items;
}

searchRouter.post("/api/search", requireSession, async (req, res, next) => {
  const parsed = searchRequestSchema.safeParse(req.body);
  if (!parsed.success) return void res.status(400).json({ error: "Skriv et søgeord (højst 200 tegn)." });
  try {
    const userId = res.locals.userId as string;
    // Samme kontekst som chatten: Microsoft-tokenet hentes først, når en Outlook-søgning kører.
    let accessToken: Promise<string> | undefined;
    const ctx: ToolContext = {
      userId,
      accessToken: () => {
        accessToken ??= refreshTokenIfNeeded(userId);
        // Fejlen når kalderen via det returnerede promise; her nulstilles kun cachen, så næste søgning prøver igen.
        accessToken.catch(() => (accessToken = undefined));
        return accessToken;
      },
      channel: "chat",
    };
    const collected = await collectEverywhere(ctx, searchEverywhereSchema.parse(parsed.data));
    if (collected.kind === "message") return void res.json({ query: parsed.data.query, items: [], message: collected.text });
    const { status } = collected;
    res.json({
      query: collected.query,
      items: toItems(collected.results),
      searched: collected.searched.map((s) => SYSTEM_NAMES[s]),
      notConnected: status.notConnected.map((s) => SYSTEM_NAMES[s]),
      failed: status.failed,
    });
  } catch (err) {
    next(err);
  }
});

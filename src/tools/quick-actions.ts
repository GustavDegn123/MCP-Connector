import { DEFAULT_TIME_ZONE } from "../lib/format.js";

// Hurtighandlinger under et chat-svar, udledt af de tools svaret brugte og de data, de returnerede.
// tool_call kører et tool med brugerens bekræftelse (POST /api/chat/action); external_link åbnes i et nyt vindue;
// open_project åbner sagen i Projekter-modulet i samme fane.
export type QuickAction =
  | { label: string; type: "tool_call"; payload: { tool: ActionTool; input: Record<string, unknown> } }
  | { label: string; type: "external_link"; payload: { url: string } }
  | { label: string; type: "open_project"; payload: { projectId: string } };

// Kun disse tools kan startes fra en knap; de kræver alle bekræftelse i chatten.
export const ACTION_TOOLS = ["send_payment_reminder", "send_quote_email", "send_quote_followup"] as const;
export type ActionTool = (typeof ACTION_TOOLS)[number];

const MAX_ACTIONS = 4;
const ECONOMIC_URL = "https://secure.e-conomic.com/";
const DINERO_URL = "https://app.dinero.dk/";
const OUTLOOK_PEOPLE_URL = "https://outlook.office.com/people/";

function parse(output: string): Record<string, any> | null {
  try {
    const value: unknown = JSON.parse(output);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : null;
  } catch {
    // Tool-svaret var ikke JSON (fx ren tekst): ingen hurtighandlinger.
    return null;
  }
}

function today(): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: DEFAULT_TIME_ZONE }).format(new Date());
}

// "Navn <a@b.dk>" eller "a@b.dk" → a@b.dk
function emailAddress(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const address = (value.match(/<([^>]+)>/)?.[1] ?? value).trim();
  return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(address) ? address : undefined;
}

function mailAction(email: string | undefined, name: unknown): QuickAction[] {
  if (!email) return [];
  const who = typeof name === "string" && name.trim() ? name.trim() : email;
  return [{ label: `Send email til ${who}`, type: "external_link", payload: { url: `mailto:${email}` } }];
}

// Et tilbudsudkast med en pris kan sendes til kunden (kortet viser modtager og mail, før noget sendes).
function sendQuoteAction(quoteId: unknown): QuickAction[] {
  return typeof quoteId === "string" ? [{ label: "Send tilbud", type: "tool_call", payload: { tool: "send_quote_email", input: { quote_id: quoteId } } }] : [];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Sagen, et tool har oprettet eller arbejdet på, så man kan gå fra chatten til projektet.
function openProjectAction(projectId: unknown): QuickAction[] {
  return typeof projectId === "string" && UUID.test(projectId) ? [{ label: "Åbn projekt", type: "open_project", payload: { projectId } }] : [];
}

function actionsForTool(tool: string, input: Record<string, any>, data: Record<string, any> | null): QuickAction[] {
  switch (tool) {
    case "create_quote_from_lead":
      return [
        ...(data && typeof data.amountExclVat === "number" && data.amountExclVat > 0 ? sendQuoteAction(data.quoteId) : []),
        ...openProjectAction(data?.projectId),
      ];
    case "create_project":
    case "update_project":
      return openProjectAction(data?.project?.id);
    case "create_quote":
      return openProjectAction(data?.quote?.projectId);
    case "get_project":
      return openProjectAction(data?.id);
    case "update_quote_item":
      return [
        ...(data?.quote?.status === "udkast" && data.quote.totals?.total > 0 ? sendQuoteAction(data.quote.id) : []),
        ...openProjectAction(data?.quote?.projectId),
      ];
    // Én knap pr. tilbud, der mangler opfølgning (kortet viser mailen, før noget sendes).
    case "list_pending_followups":
      return (Array.isArray(data?.groups) ? data.groups : [])
        .flatMap((group: any) => (Array.isArray(group?.quotes) ? group.quotes : []))
        .flatMap((q: any): QuickAction[] =>
          typeof q?.quoteId === "string"
            ? [{ label: `Følg op på ${typeof q.customer === "string" ? q.customer : "tilbuddet"}`, type: "tool_call", payload: { tool: "send_quote_followup", input: { quote_id: q.quoteId } } }]
            : [],
        );
    // e-conomic-faktura: rykker hvis den er forfalden og ikke betalt.
    case "get_invoice": {
      if (!data) return [];
      const actions: QuickAction[] = [];
      const customerNumber = data.customer?.customerNumber;
      const overdue = typeof data.remainder === "number" && data.remainder > 0 && typeof data.dueDate === "string" && data.dueDate < today();
      if (overdue && typeof customerNumber === "number") {
        actions.push({
          label: `Send rykker for faktura ${data.bookedInvoiceNumber}`,
          type: "tool_call",
          payload: { tool: "send_payment_reminder", input: { customerNumber, invoiceNumbers: [data.bookedInvoiceNumber] } },
        });
      }
      actions.push({ label: "Åbn e-conomic", type: "external_link", payload: { url: ECONOMIC_URL } });
      return actions;
    }
    case "dinero_get_invoice":
      return [{ label: "Åbn Dinero", type: "external_link", payload: { url: DINERO_URL } }];
    case "get_customer":
      return data ? mailAction(emailAddress(data.email), data.name) : [];
    case "dinero_get_contact":
      return data ? mailAction(emailAddress(data.email), data.name) : [];
    // Outlook-kontakt: compose og kontakten i Outlook på nettet.
    case "get_contact":
      if (!data) return [];
      return [
        ...mailAction(emailAddress(data.emails?.[0]), data.name),
        { label: "Åbn i Outlook", type: "external_link", payload: { url: OUTLOOK_PEOPLE_URL } },
      ];
    default:
      return [];
  }
}

// Handlinger for ét gennemført tool-kald; fejl giver ingen handlinger.
export function quickActionsFor(tool: string, input: unknown, output: string): QuickAction[] {
  const args = input && typeof input === "object" ? (input as Record<string, any>) : {};
  return actionsForTool(tool, args, parse(output));
}

// Samler handlinger fra flere tool-kald uden dubletter.
export function mergeActions(existing: QuickAction[], added: QuickAction[]): QuickAction[] {
  const seen = new Set(existing.map((a) => JSON.stringify([a.label, a.payload])));
  const merged = [...existing];
  for (const action of added) {
    const key = JSON.stringify([action.label, action.payload]);
    if (seen.has(key) || merged.length >= MAX_ACTIONS) continue;
    seen.add(key);
    merged.push(action);
  }
  return merged;
}

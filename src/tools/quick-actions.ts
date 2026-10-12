import { DEFAULT_TIME_ZONE } from "../lib/format.js";

// Hurtighandlinger under et chat-svar, udledt af de tools svaret brugte og de data, de returnerede.
// tool_call kører et tool med brugerens bekræftelse (POST /api/chat/action); external_link åbnes i et nyt vindue.
export type QuickAction =
  | { label: string; type: "tool_call"; payload: { tool: ActionTool; input: Record<string, unknown> } }
  | { label: string; type: "external_link"; payload: { url: string } };

// Kun disse tools kan startes fra en knap; de kræver alle bekræftelse i chatten.
export const ACTION_TOOLS = ["send_payment_reminder"] as const;
export type ActionTool = (typeof ACTION_TOOLS)[number];

const MAX_ACTIONS = 4;
const ECONOMIC_URL = "https://secure.e-conomic.com/";
const DINERO_URL = "https://app.dinero.dk/";
const OUTLOOK_PEOPLE_URL = "https://outlook.office.com/people/";
const RESIGHTS_URL = "https://app.resights.dk/";

function parse(output: string): Record<string, any> | null {
  try {
    const value: unknown = JSON.parse(output);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : null;
  } catch {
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

// Resights har ikke dokumenteret et link til en bestemt ejendom; sæt RESIGHTS_PROPERTY_URL (fx ".../{bfe}") når formatet kendes.
function resightsPropertyAction(bfe: unknown): QuickAction[] {
  const template = process.env.RESIGHTS_PROPERTY_URL;
  if (template && (typeof bfe === "number" || typeof bfe === "string")) {
    return [{ label: "Se detaljer i Resights", type: "external_link", payload: { url: template.replace("{bfe}", encodeURIComponent(String(bfe))) } }];
  }
  return [{ label: "Åbn Resights", type: "external_link", payload: { url: RESIGHTS_URL } }];
}

function actionsForTool(tool: string, input: Record<string, any>, data: Record<string, any> | null): QuickAction[] {
  switch (tool) {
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
    case "get_property":
    case "get_property_transactions":
    case "get_property_owners":
      return resightsPropertyAction(data?.bfeNumber ?? input.bfeNumber);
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

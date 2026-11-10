import * as z from "zod/v4";
import { defineUserTool, type ConnectorTool } from "../../tools/types.js";
import { createConnectLink } from "../../auth/connect-link.js";
import { PERSONAL_CONNECTORS, type PersonalConnector } from "../../db/organizations.js";
import { enabledPersonalConnectors, getConnectorStatus, getUserByEmail, hasAccess, personalConnectorDisabledMessage } from "../../db/users.js";
import { suggestedQuestions } from "../../tools/suggestions.js";

// Lader brugeren se og forbinde sine services direkte fra Claude.ai/Desktop (MCP) – uden login i web-appen.

const CONNECTOR_LABELS: Record<PersonalConnector, string> = {
  outlook: "Microsoft 365 (Outlook, Calendar, OneDrive, Teams, SharePoint, Contacts, To Do)",
  google: "Google Workspace (Gmail, Calendar, Drive, Contacts, Tasks)",
  slack: "Slack",
  economic: "e-conomic",
  dinero: "Dinero (fakturaer, kontakter, produkter og saldobalance)",
  eregnskab: "e-Regnskab (kunder, tilbud, aftaler, fakturaer, tid og lager)",
  ordrestyring: "Ordrestyring.dk (sager, kunder, timer, materialer, fakturaer og kalender)",
  minuba: "Minuba (ordrer, kunder, timer, udgifter, fakturaer, ekstraarbejde og kalkulation)",
};

export const connectionStatusSchema = z.object({});

export const connectServiceSchema = z.object({
  service: z.enum(PERSONAL_CONNECTORS).describe("Servicen der skal forbindes: outlook (Microsoft 365), google, slack, economic, dinero, eregnskab, ordrestyring eller minuba"),
});

async function connectionStatus(userId: string): Promise<string> {
  const user = await getUserByEmail(userId);
  if (!hasAccess(user)) return "Brugeren har ikke adgang.";

  const status = (await getConnectorStatus([user.email])).get(user.email)!;
  const connected: Record<PersonalConnector, string | null> = {
    outlook: status.outlook ? "" : null,
    google: status.google.connected ? "" : null,
    slack: status.slack.connected ? (status.slack.teamName ?? "") : null,
    economic: status.economic.connected ? (status.economic.companyName ?? "") : null,
    dinero: status.dinero.connected ? (status.dinero.organizationName ?? "") : null,
    eregnskab: status.eregnskab.connected ? `${status.eregnskab.companyName ?? ""}${status.eregnskab.demo ? " – demo mode" : ""}`.trim() : null,
    ordrestyring: status.ordrestyring.connected ? `${status.ordrestyring.companyName ?? ""}${status.ordrestyring.demo ? " – demo mode" : ""}`.trim() : null,
    minuba: status.minuba.connected ? `${status.minuba.companyName ?? ""}${status.minuba.demo ? " – demo mode" : ""}`.trim() : null,
  };
  const allowed = enabledPersonalConnectors(user);

  const lines = PERSONAL_CONNECTORS.map((connector) => {
    const label = CONNECTOR_LABELS[connector];
    if (!allowed.includes(connector)) return `- ${label}: ikke aktiveret af organisationen`;
    const detail = connected[connector];
    if (detail === null) return `- ${label}: ikke forbundet`;
    return `- ${label}: forbundet${detail ? ` (${detail})` : ""}`;
  });
  if (status.sql.personal || status.sql.shared) lines.push(`- SQL Server: forbundet${status.sql.sharedName ? ` (${status.sql.sharedName})` : ""}`);

  return [
    `Forbindelser for ${user.email}:`,
    ...lines,
    "",
    "Brug connect_service for at få et link til at forbinde en service, der ikke er forbundet.",
  ].join("\n");
}

async function connectService(userId: string, { service }: z.output<typeof connectServiceSchema>): Promise<string> {
  const user = await getUserByEmail(userId);
  if (!hasAccess(user)) return "Brugeren har ikke adgang.";
  if (!enabledPersonalConnectors(user).includes(service)) return personalConnectorDisabledMessage(service);

  return [
    `Link til at forbinde ${CONNECTOR_LABELS[service]}:`,
    createConnectLink(user.email, service),
    "",
    "Giv brugeren linket som et klikbart link. Det åbnes i browseren, er personligt og virker i 15 minutter.",
    "Når forbindelsen er godkendt, kan brugeren vende tilbage hertil, og så virker tools for servicen med det samme.",
  ].join("\n");
}

export const suggestedQuestionsSchema = z.object({});

// Samme forslag som web-chattens startskærm, så Claude.ai/Desktop kan tilbyde dem i sin første besked.
async function suggestedQuestionsText(userId: string): Promise<string> {
  const questions = await suggestedQuestions(userId);
  if (!questions.length) return "Ingen forslag: brugerens organisation har ikke sat nogen systemer op endnu. Brugeren kan bede dig læse en webside.";
  return [
    "Foreslåede spørgsmål ud fra brugerens systemer:",
    ...questions.map((q) => `- ${q.text}`),
    "",
    "Vis dem som korte forslag, brugeren kan vælge imellem.",
  ].join("\n");
}

export const connectionTools: ConnectorTool[] = [
  defineUserTool({
    name: "connection_status",
    description:
      "Viser hvilke services (Microsoft 365, Google, Slack, e-conomic, Dinero, SQL) brugeren har forbundet. " +
      "Brug når brugeren spørger hvad der er forbundet, eller før du foreslår at forbinde noget.",
    schema: connectionStatusSchema,
    annotations: { title: "Forbindelsesstatus", readOnlyHint: true, openWorldHint: false },
    run: (userId) => connectionStatus(userId),
  }),
  defineUserTool({
    name: "connect_service",
    description:
      "Giver et personligt link, som brugeren åbner i browseren for at forbinde en service (Microsoft 365, Google, Slack, e-conomic eller Dinero). " +
      "Brug når brugeren vil forbinde en service, eller når et andet tool svarer at der ingen forbindelse er. " +
      "Brugeren behøver ikke logge ind i web-appen først.",
    schema: connectServiceSchema,
    annotations: { title: "Forbind service", readOnlyHint: true, openWorldHint: false },
    run: (userId, args) => connectService(userId, args),
  }),
  defineUserTool({
    name: "get_suggested_questions",
    description:
      "Giver 3-4 forslag til spørgsmål, brugeren kan stille, ud fra de systemer brugeren har forbundet. " +
      "Brug i starten af en samtale, eller når brugeren spørger, hvad du kan hjælpe med.",
    schema: suggestedQuestionsSchema,
    annotations: { title: "Foreslåede spørgsmål", readOnlyHint: true, openWorldHint: false },
    run: (userId) => suggestedQuestionsText(userId),
  }),
];

import * as z from "zod/v4";
import { type ConnectorTool, defineOpenTool } from "../../tools/types.js";
import { listAuditEntries } from "../../db/audit.js";
import { actionLabel } from "../../services/audit.js";
import { DEFAULT_TIME_ZONE } from "../../lib/format.js";

export const viewAuditLogSchema = z.object({
  days: z.number().int().min(1).max(365).default(1).describe("Antal dage tilbage: 1 = i dag, 7 = den seneste uge"),
  connector: z.string().trim().min(1).max(40).optional()
    .describe("Begræns til én connector: outlook, google, slack, economic, dinero, construction, sync, presentations"),
});

const CONNECTOR_NAMES: Record<string, string> = {
  outlook: "Microsoft 365",
  google: "Google Workspace",
  slack: "Slack",
  economic: "e-conomic",
  dinero: "Dinero",
  construction: "Sager og tilbud",
  sync: "Regnskabsdata",
  presentations: "Præsentationer",
};

// Brugeren skriver typisk visningsnavnet ("e-conomic", "Microsoft"); loggen bruger connector-nøglen.
const CONNECTOR_ALIASES: Record<string, string> = {
  "e-conomic": "economic",
  microsoft: "outlook",
  "microsoft 365": "outlook",
  gmail: "google",
  "google workspace": "google",
};

const timeFormat = new Intl.DateTimeFormat("da-DK", { dateStyle: "medium", timeStyle: "short", timeZone: DEFAULT_TIME_ZONE });

// "1 dag" = fra midnat i dag (dansk tid), "7 dage" = fra midnat for 6 dage siden.
function startOfPeriod(days: number): Date {
  const now = new Date();
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: DEFAULT_TIME_ZONE }).format(now);
  // "GMT+02:00" (sommertid) eller "GMT+01:00"; ved midnat er det samme offset som nu, undtagen lige omkring tidsskift.
  const offset = new Intl.DateTimeFormat("en-US", { timeZone: DEFAULT_TIME_ZONE, timeZoneName: "longOffset" })
    .formatToParts(now)
    .find((part) => part.type === "timeZoneName")!.value.replace("GMT", "") || "Z";
  return new Date(new Date(`${today}T00:00:00${offset}`).getTime() - (days - 1) * 86_400_000);
}

async function viewAuditLog(userId: string, { days, connector }: z.output<typeof viewAuditLogSchema>): Promise<string> {
  const key = connector ? CONNECTOR_ALIASES[connector.toLowerCase()] ?? connector.toLowerCase() : undefined;
  const entries = await listAuditEntries(userId, startOfPeriod(days), key);
  const period = days === 1 ? "i dag" : `de seneste ${days} dage`;
  const scope = key ? ` i ${CONNECTOR_NAMES[key] ?? key}` : "";
  if (entries.length === 0) return `Ingen registrerede handlinger${scope} ${period}.`;

  const lines = entries.map((e) => {
    const approval = e.confirmed ? "godkendt af dig i chatten" : e.metadata?.channel === "mcp" ? "via Claude (MCP)" : "uden særskilt godkendelse";
    return `- ${timeFormat.format(new Date(e.created_at))} · ${CONNECTOR_NAMES[e.connector] ?? e.connector} · ${e.description ?? actionLabel(e.action)} (${approval})`;
  });
  return [
    `${entries.length} registrerede handlinger${scope} ${period}${entries.length === 100 ? " (viser de 100 nyeste)" : ""}:`,
    ...lines,
  ].join("\n");
}

export const auditTools: ConnectorTool[] = [
  defineOpenTool({
    name: "view_audit_log",
    description:
      "Viser brugerens egen audit-log: skrivende handlinger som sendte mails, oprettede fakturaer, rykkere og kalenderbegivenheder, " +
      "med tidspunkt og om handlingen blev godkendt. Brug når brugeren spørger fx 'Hvad har jeg gjort i dag?' eller 'Hvilke fakturaer har jeg oprettet denne uge?'.",
    schema: viewAuditLogSchema,
    annotations: { title: "Audit-log", readOnlyHint: true, openWorldHint: false },
    run: viewAuditLog,
  }),
];

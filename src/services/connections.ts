import { GraphError } from "@microsoft/microsoft-graph-client";
import type { WebClient } from "@slack/web-api";
import { type DineroClient, getOrgDineroClient, withDineroClient } from "../connectors/dinero/auth.js";
import { getOrgEconomicClient } from "../connectors/economic/api.js";
import { type EconomicClient, withEconomicClient } from "../connectors/economic/auth.js";
import { type EregnskabClient, withEregnskabClient } from "../connectors/eregnskab/auth.js";
import { type GoogleAuth, withGoogleClient } from "../connectors/google/auth.js";
import { refreshTokenIfNeeded } from "../connectors/microsoft/auth.js";
import { withMinubaApi } from "../connectors/minuba/auth.js";
import type { MinubaApi } from "../connectors/minuba/types.js";
import { withOrdrestyringClient } from "../connectors/ordrestyring/auth.js";
import type { OrdrestyringApi } from "../connectors/ordrestyring/types.js";
import { withSlackClient } from "../connectors/slack/auth.js";
import { hasPersonalConnection } from "../db/connections.js";
import type { PersonalConnector } from "../db/organizations.js";
import { personalConnectorBlocked } from "../db/users.js";
import { SERVER_URL } from "../lib/env.js";

// Adgang til brugernes forbindelser for tools (MCP og chat) og agenter: org-tjek, credentials (dekrypteret i db-laget)
// og fejloversættelse ét sted. Tools og agenter henter aldrig selv tokens eller forbindelser.

export interface ServiceContext {
  userId: string;
  // Outlook-tokenet genbruges inden for én request (createServiceContext). Uden det hentes det ved hvert kald.
  accessToken?: () => Promise<string>;
  // Til audit-loggen: hvor kaldet kom fra, og om brugeren eksplicit godkendte handlingen.
  // "web": handlinger i web-appen uden for chatten (fx godkendelser på Agenter-siden). "agent": agentens egne handlinger.
  channel?: "chat" | "mcp" | "web" | "agent";
  confirmed?: boolean;
}

// Kontekst for en request (chat, søgning, MCP): Microsoft-tokenet hentes først, når et Outlook-kald faktisk kører.
export function createServiceContext(userId: string, channel: ServiceContext["channel"]): ServiceContext & { accessToken: () => Promise<string> } {
  let token: Promise<string> | undefined;
  return {
    userId,
    channel,
    accessToken: () => {
      token ??= refreshTokenIfNeeded(userId);
      // Fejlen når kalderen via det returnerede promise; her nulstilles kun cachen, så næste kald prøver igen.
      token.catch(() => (token = undefined));
      return token;
    },
  };
}

// --- Org-tjek ---

export class ConnectorBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConnectorBlockedError";
  }
}

// En forklaring, hvis organisationen ikke har slået connectoren til for brugeren, ellers null.
export const connectorBlocked = personalConnectorBlocked;

export async function assertConnectorAllowed(userId: string, connector: PersonalConnector): Promise<void> {
  const blocked = await connectorBlocked(userId, connector);
  if (blocked) throw new ConnectorBlockedError(blocked);
}

// Tilladt og forbundet: til valgfrie opslag (bekræftelseskort, overblik), der hellere springes over end fejler.
export async function isConnected(userId: string, connector: PersonalConnector): Promise<boolean> {
  return !(await connectorBlocked(userId, connector)) && (await hasPersonalConnection(userId, connector));
}

// --- Credentials ---

// Hvad fn får for hver connector. Outlook: et Graph access token.
export interface ConnectorCredentials {
  outlook: string;
  google: GoogleAuth;
  slack: WebClient;
  economic: EconomicClient;
  dinero: DineroClient;
  eregnskab: EregnskabClient;
  ordrestyring: OrdrestyringApi;
  minuba: MinubaApi;
}

type Opener<C> = <T>(ctx: ServiceContext, fn: (credentials: C) => Promise<T>) => Promise<T>;

async function withOutlook<T>(ctx: ServiceContext, fn: (accessToken: string) => Promise<T>): Promise<T> {
  // OutlookNotConnectedError kastes videre med sin besked: intet er udført.
  const accessToken = await (ctx.accessToken?.() ?? refreshTokenIfNeeded(ctx.userId));
  try {
    return await fn(accessToken);
  } catch (err) {
    // 403 skyldes typisk manglende samtykke hos brugere, der forbandt før OneDrive, To Do osv. kom til.
    if (err instanceof GraphError && err.statusCode === 403) {
      throw new Error(`Microsoft afviste adgangen (${err.message}). Hvis du forbandt Microsoft 365, før denne funktion kom til, ` +
        `skal du forbinde igen via ${SERVER_URL}/auth/microsoft/connect for at give de nye tilladelser.`);
    }
    throw err;
  }
}

// Hver connectors with*-funktion kaster sin "ikke forbundet"-besked og oversætter API-fejl.
const OPENERS: { [C in PersonalConnector]: Opener<ConnectorCredentials[C]> } = {
  outlook: withOutlook,
  google: (ctx, fn) => withGoogleClient(ctx.userId, fn),
  slack: (ctx, fn) => withSlackClient(ctx.userId, fn),
  economic: (ctx, fn) => withEconomicClient(ctx.userId, fn),
  dinero: (ctx, fn) => withDineroClient(ctx.userId, fn),
  eregnskab: (ctx, fn) => withEregnskabClient(ctx.userId, fn),
  ordrestyring: (ctx, fn) => withOrdrestyringClient(ctx.userId, fn),
  minuba: (ctx, fn) => withMinubaApi(ctx.userId, fn),
};

// Kører fn med brugerens forbindelse. Kaster ConnectorBlockedError, hvis organisationen har slået connectoren fra,
// og connectorens egen fejl, hvis brugeren ikke har forbundet den.
export async function withConnection<C extends PersonalConnector, T>(
  ctx: ServiceContext,
  connector: C,
  fn: (credentials: ConnectorCredentials[C]) => Promise<T>,
): Promise<T> {
  await assertConnectorAllowed(ctx.userId, connector);
  return (OPENERS[connector] as Opener<ConnectorCredentials[C]>)(ctx, fn);
}

// --- Organisationens regnskabssystem (sync-jobbene) ---
// Org-tjekket ligger i opslaget: forbindelsen findes kun via organisationens egne aktive brugere, og kun når
// organisationen har connectoren slået til (db/supabase.ts: getOrgDineroConnection/getOrgEconomicConnection).
export const orgDineroClient = getOrgDineroClient;
export const orgEconomicClient = getOrgEconomicClient;

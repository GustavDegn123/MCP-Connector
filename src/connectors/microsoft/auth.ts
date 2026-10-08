import {
  ConfidentialClientApplication,
  InteractionRequiredAuthError,
  LogLevel,
  type AuthenticationResult,
} from "@azure/msal-node";
import { Client } from "@microsoft/microsoft-graph-client";
import { requireEnv } from "../../lib/env.js";
import { getTokens, upsertTokens } from "../../db/supabase.js";

const TENANT_ID = process.env.AZURE_TENANT_ID || "consumers";

// Teams og SharePoint findes kun for arbejds-/skolekonti. Personlige Microsoft-konti (tenant "consumers")
// kan ikke give samtykke til dem, så de bedes der ikke om – ellers kan hele login'et fejle.
export const WORK_ACCOUNTS = TENANT_ID !== "consumers";
const WORK_ACCOUNT_SCOPES = ["Sites.Read.All", "Chat.Read", "ChannelMessage.Read.All", "Team.ReadBasic.All"];

// Bruges af /auth/microsoft/connect (auth/routes.ts).
export const SCOPES = [
  "Mail.Read",
  "Mail.Send",
  "Calendars.Read",
  "Calendars.ReadWrite",
  "Files.Read",
  "Files.ReadWrite",
  "Contacts.Read",
  "Tasks.ReadWrite",
  ...(WORK_ACCOUNTS ? WORK_ACCOUNT_SCOPES : []),
  "offline_access",
  "openid",
  "email",
  "profile",
];
// Ældre samtykker: brugere der forbandt før nye scopes kom til, beholder adgangen indtil de forbinder igen.
const LEGACY_SCOPE_SETS = [
  ["Mail.Read", "Mail.Send", "Calendars.Read", "Calendars.ReadWrite", "offline_access"],
  ["Mail.Read", "Mail.Send", "offline_access"],
];

const PROVIDER = "outlook";
// Forny lidt før udløb, så et token ikke dør midt i et Graph-kald.
const EXPIRY_BUFFER_MS = 5 * 60 * 1000;

export interface TokenSet {
  accessToken: string;
  refreshToken: string;
  expiresAt: Date;
}

// En frisk instans pr. token-udveksling, så dens in-memory cache kun
// indeholder netop det refresh token, vi skal trække ud bagefter.
export function createMsalClient(): ConfidentialClientApplication {
  return new ConfidentialClientApplication({
    auth: {
      clientId: requireEnv("AZURE_CLIENT_ID"),
      clientSecret: requireEnv("AZURE_CLIENT_SECRET"),
      authority: `https://login.microsoftonline.com/${TENANT_ID}`,
    },
    system: {
      loggerOptions: {
        loggerCallback: () => {},
        logLevel: LogLevel.Warning,
      },
    },
  });
}

// MSAL returnerer ikke refresh tokenet i AuthenticationResult – det ligger kun i cachen.
function readRefreshToken(msal: ConfidentialClientApplication): string | undefined {
  const cache = JSON.parse(msal.getTokenCache().serialize()) as {
    RefreshToken?: Record<string, { secret: string }>;
  };
  return Object.values(cache.RefreshToken ?? {})[0]?.secret;
}

export function toTokenSet(
  msal: ConfidentialClientApplication,
  result: AuthenticationResult | null,
  previousRefreshToken?: string,
): TokenSet {
  if (!result?.accessToken) throw new Error("Fik ingen access token fra Microsoft");

  const refreshToken = readRefreshToken(msal) ?? previousRefreshToken;
  if (!refreshToken) throw new Error("Fik intet refresh token – mangler offline_access scope?");

  return {
    accessToken: result.accessToken,
    refreshToken,
    expiresAt: result.expiresOn ?? new Date(Date.now() + 3600 * 1000),
  };
}

export function createGraphClient(accessToken: string): Client {
  return Client.init({
    authProvider: (done) => done(null, accessToken),
  });
}

export const OUTLOOK_NOT_CONNECTED = "Ingen Microsoft 365-forbindelse. Forbind Outlook via Forbindelser i topmenuen, eller brug connect_service for at få et forbindelseslink.";

// Outlook er en valgfri connector: tools fanger denne fejl og svarer med OUTLOOK_NOT_CONNECTED.
export class OutlookNotConnectedError extends Error {
  constructor() {
    super(OUTLOOK_NOT_CONNECTED);
    this.name = "OutlookNotConnectedError";
  }
}

export async function refreshTokenIfNeeded(userId: string): Promise<string> {
  const tokens = await getTokens(userId, PROVIDER);
  if (!tokens) throw new OutlookNotConnectedError();

  if (tokens.expiresAt.getTime() - Date.now() > EXPIRY_BUFFER_MS) {
    return tokens.accessToken;
  }

  const msal = createMsalClient();
  // Manglende samtykke til nye scopes må ikke slå mail ihjel; de nye tools fejler så indtil næste login.
  const scopeSets = [SCOPES, ...LEGACY_SCOPE_SETS];
  let result: AuthenticationResult | null = null;
  for (const [i, scopes] of scopeSets.entries()) {
    try {
      result = await msal.acquireTokenByRefreshToken({ refreshToken: tokens.refreshToken, scopes });
      break;
    } catch (err) {
      if (!(err instanceof InteractionRequiredAuthError) || i === scopeSets.length - 1) throw err;
    }
  }
  const fresh = toTokenSet(msal, result, tokens.refreshToken);

  await upsertTokens(userId, PROVIDER, fresh.accessToken, fresh.refreshToken, fresh.expiresAt);
  return fresh.accessToken;
}

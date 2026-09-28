import {
  ConfidentialClientApplication,
  InteractionRequiredAuthError,
  LogLevel,
  type AuthenticationResult,
} from "@azure/msal-node";
import { Client } from "@microsoft/microsoft-graph-client";
import { requireEnv, SERVER_URL } from "./env.js";
import { getTokens, upsertTokens } from "./supabase.js";

export const SCOPES = ["Mail.Read", "Mail.Send", "Calendars.Read", "Calendars.ReadWrite", "offline_access"];
// Brugere der loggede ind før kalender-scopes kom til, har kun givet samtykke til mail.
const MAIL_ONLY_SCOPES = ["Mail.Read", "Mail.Send", "offline_access"];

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
  const tenantId = process.env.AZURE_TENANT_ID || "consumers";
  return new ConfidentialClientApplication({
    auth: {
      clientId: requireEnv("AZURE_CLIENT_ID"),
      clientSecret: requireEnv("AZURE_CLIENT_SECRET"),
      authority: `https://login.microsoftonline.com/${tenantId}`,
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

export const OUTLOOK_NOT_CONNECTED = `Ingen Outlook-forbindelse. Forbind Outlook via ${SERVER_URL}/auth/microsoft/connect.`;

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
  let result: AuthenticationResult | null;
  try {
    result = await msal.acquireTokenByRefreshToken({ refreshToken: tokens.refreshToken, scopes: SCOPES });
  } catch (err) {
    // Manglende kalender-samtykke må ikke slå mail ihjel; kalender-tools fejler så indtil næste login.
    if (!(err instanceof InteractionRequiredAuthError)) throw err;
    result = await msal.acquireTokenByRefreshToken({ refreshToken: tokens.refreshToken, scopes: MAIL_ONLY_SCOPES });
  }
  const fresh = toTokenSet(msal, result, tokens.refreshToken);

  await upsertTokens(userId, PROVIDER, fresh.accessToken, fresh.refreshToken, fresh.expiresAt);
  return fresh.accessToken;
}

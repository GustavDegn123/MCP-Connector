import { OAuthError, OAuthErrorCode, type AuthInfo, type OAuthTokenVerifier } from "@modelcontextprotocol/server";
import { getMcpToken } from "../db/supabase.js";
import { REFRESH_SCOPE } from "./oauth.js";
import { getUserByEmail, hasAccess } from "../db/users.js";

// requireBearerAuth svarer kun 401 (og får Claude til at logge ind igen) på OAuthError –
// andre fejl bliver til 500.
export const verifier: OAuthTokenVerifier = {
  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const record = await getMcpToken(token);

    if (!record || record.scopes.includes(REFRESH_SCOPE)) {
      throw new OAuthError(OAuthErrorCode.InvalidToken, "Ukendt access token");
    }
    if (record.expiresAt.getTime() <= Date.now()) {
      throw new OAuthError(OAuthErrorCode.InvalidToken, "Access token er udløbet");
    }
    // En deaktiveret bruger mister også adgangen via Claude med det samme.
    const user = await getUserByEmail(record.userId);
    if (!hasAccess(user)) {
      throw new OAuthError(OAuthErrorCode.InvalidToken, "Brugeren har ikke længere adgang");
    }

    return {
      token: record.token,
      clientId: record.clientId,
      scopes: record.scopes,
      expiresAt: Math.floor(record.expiresAt.getTime() / 1000),
      extra: { userId: record.userId },
    };
  },
};

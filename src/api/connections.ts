import { Router } from "express";
import { connectionStatus, pendingForSession } from "../auth/oauth.js";
import { getSessionUser, requireSession } from "../auth/session.js";
import { ADMIN_MANAGED_CONNECTORS, getTheme } from "../db/organizations.js";
import { getConnectedAt } from "../db/connections.js";
import { getAvatarUrl } from "../db/logos.js";
import { MCP_URL } from "./mcp.js";
import { enabledPersonalConnectors, getConnectorStatus, type User } from "../db/users.js";
import { suggestedQuestions } from "../tools/suggestions.js";

export const connectionsRouter = Router();

connectionsRouter.get("/api/connections", async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    // Med pending skal anmodningen passe til sessionen; uden bruges sessionen alene.
    const user = req.query.pending !== undefined ? (await pendingForSession(req))?.user : await getSessionUser(req);
    if (!user) {
      res.status(401).json({ error: "Ikke logget ind" });
      return;
    }
    res.json({ ...(await connectionStatus(user.email)), enabled: enabledPersonalConnectors(user) });
  } catch (err) {
    next(err);
  }
});

connectionsRouter.get("/api/me", requireSession, async (_req, res) => {
  const user = res.locals.user as User;
  const isPlatformAdmin = user.role === "platform_admin";
  const me = {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    role: user.role,
    organization: user.organization,
    enabledPersonalConnectors: enabledPersonalConnectors(user),
    onboardingCompleted: user.onboardingCompleted,
    theme: user.orgId ? await getTheme(user.orgId) : {},
    // Forbindelser som kun platform admin kan afbryde; UI'et skjuler "Afbryd" for andre.
    adminManagedConnectors: ADMIN_MANAGED_CONNECTORS,
    ...(isPlatformAdmin ? { mcpUrl: MCP_URL.href } : {}),
  };
  // Forbindelser, datoer og profilbillede er ekstra: chatten skal stadig kunne vise brugeren, hvis et opslag fejler.
  const [connectors, connectedAt, avatarUrl] = await Promise.all([
    getConnectorStatus([user.email]).then((status) => status.get(user.email)).catch((err) => {
      console.error("Kunne ikke hente forbindelser:", err);
      return null;
    }),
    getConnectedAt(user.email).catch((err) => {
      console.error("Kunne ikke hente forbindelsesdatoer:", err);
      return {};
    }),
    getAvatarUrl(user.id).catch((err) => {
      console.error("Kunne ikke hente profilbillede:", err);
      return null;
    }),
  ]);
  res.json({ ...me, connectors, connectedAt, avatarUrl });
});

// Forslag til startskærmen i chatten og onboarding; samme liste som MCP-toolet get_suggested_questions.
connectionsRouter.get("/api/suggestions", requireSession, async (_req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    res.json({ questions: await suggestedQuestions(res.locals.userId as string) });
  } catch (err) {
    next(err);
  }
});

import { Router } from "express";
import { connectionStatus, pendingForSession } from "../auth/oauth.js";
import { getSessionUser, requireSession } from "../auth/session.js";
import { getTheme } from "../db/organizations.js";
import { enabledPersonalConnectors, getConnectorStatus, type User } from "../db/users.js";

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
  const me = {
    email: user.email,
    displayName: user.displayName,
    role: user.role,
    organization: user.organization,
    enabledPersonalConnectors: enabledPersonalConnectors(user),
    theme: user.orgId ? await getTheme(user.orgId) : {},
  };
  try {
    const connectors = (await getConnectorStatus([user.email])).get(user.email);
    res.json({ ...me, connectors });
  } catch (err) {
    // Chatten skal stadig kunne vise brugeren, selvom opslaget af forbindelser fejler.
    console.error("Kunne ikke hente forbindelser:", err);
    res.json({ ...me, connectors: null });
  }
});

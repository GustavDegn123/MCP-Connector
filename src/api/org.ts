import { Router, type Request, type Response } from "express";
import * as z from "zod/v4";
import { requireAdmin, requirePlatformAdmin } from "../auth/session.js";
import { getOrganization } from "../db/organizations.js";
import { deleteUser, getConnectorStatus, getUserById, getUsersByOrg, updateUserRole, type User } from "../db/users.js";
import { canAccessOrg, inviteUser, publicUser } from "./admin.js";

// Brugere i "min organisation". Org admin kan kun se brugerne i sin egen org (read-only);
// invitation, roller og fjernelse er platform admins, som vælger org med ?orgId= (org-kontekst på indstillingssiden).

const idSchema = z.uuid();

export const orgRouter = Router();
orgRouter.use("/api/org", requireAdmin);

// Finder orgen for requesten eller svarer med fejl og returnerer null.
async function resolveOrgId(req: Request, res: Response): Promise<string | null> {
  const admin = res.locals.user as User;
  const requested = typeof req.query.orgId === "string" && req.query.orgId ? req.query.orgId : null;
  const orgId = requested ?? admin.orgId;
  if (!orgId) {
    res.status(400).json({ error: admin.role === "platform_admin" ? "Vælg en organisation (orgId)." : "Din bruger er ikke tilknyttet en organisation." });
    return null;
  }
  if (!idSchema.safeParse(orgId).success) {
    res.status(400).json({ error: "Ugyldigt organisations-id." });
    return null;
  }
  if (!canAccessOrg(admin, orgId)) {
    res.status(403).json({ error: "Ingen adgang til organisationen." });
    return null;
  }
  if (!(await getOrganization(orgId))) {
    res.status(404).json({ error: "Organisationen findes ikke." });
    return null;
  }
  return orgId;
}

// Målbrugeren skal være i orgen, ikke være en selv og ikke være platform admin.
async function resolveTarget(req: Request, res: Response, orgId: string): Promise<User | null> {
  const admin = res.locals.user as User;
  const id = String(req.params.id);
  if (!idSchema.safeParse(id).success) {
    res.status(400).json({ error: "Ugyldigt bruger-id." });
    return null;
  }
  const target = await getUserById(id);
  if (!target || target.orgId !== orgId) {
    res.status(404).json({ error: "Brugeren findes ikke i organisationen." });
    return null;
  }
  if (target.id === admin.id) {
    res.status(400).json({ error: "Du kan ikke ændre din egen bruger her." });
    return null;
  }
  if (target.role === "platform_admin") {
    res.status(403).json({ error: "Platformadministratorer kan ikke ændres her." });
    return null;
  }
  return target;
}

orgRouter.get("/api/org/users", async (req, res, next) => {
  try {
    const orgId = await resolveOrgId(req, res);
    if (!orgId) return;
    const users = await getUsersByOrg(orgId);
    const status = await getConnectorStatus(users.map((user) => user.email));
    res.json({ orgId, users: users.map((user) => ({ ...publicUser(user), connectors: status.get(user.email) })) });
  } catch (err) { next(err); }
});

orgRouter.post("/api/org/invite", requirePlatformAdmin, async (req, res, next) => {
  try {
    const orgId = await resolveOrgId(req, res);
    if (!orgId) return;
    await inviteUser(res.locals.user as User, orgId, req.body, res);
  } catch (err) { next(err); }
});

orgRouter.patch("/api/org/users/:id/role", requirePlatformAdmin, async (req, res, next) => {
  try {
    const parsed = z.object({ role: z.enum(["org_admin", "user"]) }).safeParse(req.body);
    if (!parsed.success) return void res.status(400).json({ error: "Rollen skal være user eller org_admin." });
    const orgId = await resolveOrgId(req, res);
    if (!orgId) return;
    const target = await resolveTarget(req, res, orgId);
    if (!target) return;
    const user = await updateUserRole(target.id, parsed.data.role);
    res.status(user ? 200 : 404).json(user ? { user: publicUser(user) } : { error: "Brugeren findes ikke." });
  } catch (err) { next(err); }
});

orgRouter.delete("/api/org/users/:id", requirePlatformAdmin, async (req, res, next) => {
  try {
    const orgId = await resolveOrgId(req, res);
    if (!orgId) return;
    const target = await resolveTarget(req, res, orgId);
    if (!target) return;
    try {
      await deleteUser(target.id);
    } catch (err) {
      if (err instanceof Error && err.message === "FOREIGN_KEY") {
        return void res.status(409).json({ error: "Brugeren har oprettet en organisation og kan ikke fjernes. Deaktiver brugeren i stedet." });
      }
      throw err;
    }
    res.json({ success: true });
  } catch (err) { next(err); }
});

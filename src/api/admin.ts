import { Router, type Response } from "express";
import * as z from "zod/v4";
import { sendMagicLinkEmail } from "../lib/email.js";
import { createMagicLink } from "../auth/magic-link.js";
import { requireAdmin, requirePlatformAdmin } from "../auth/session.js";
import { addOrgConnector, createOrganization, getSystemPrompt, getTheme, MAX_SYSTEM_PROMPT_CHARS, PERSONAL_CONNECTORS, setEnabledPersonalConnectors, setSystemPrompt, setTheme, getOrgConnector, getOrgConnectors, getOrganization, getOrganizationBySlug, listOrganizations, removeOrgConnector, updateOrganization } from "../db/organizations.js";
import { testConnectionConfig } from "../connectors/sql/connection.js";
import { activateUser, createUser, deactivateUser, getConnectorStatus, getUserByEmail, getUserById, getUsersByOrg, listUsers, updateUserRole, type User } from "../db/users.js";

const idSchema = z.uuid();
const orgSchema = z.object({ name: z.string().trim().min(1).max(200), slug: z.string().trim().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(100), plan: z.enum(["trial", "starter", "professional", "enterprise"]).default("trial") });
const updateOrgSchema = z.object({ name: z.string().trim().min(1).max(200).optional(), plan: z.enum(["trial", "starter", "professional", "enterprise"]).optional(), active: z.boolean().optional() });
const inviteSchema = z.object({ email: z.email().max(320), displayName: z.string().trim().max(200).optional(), role: z.enum(["org_admin", "user"]).default("user") });
const sqlConfigSchema = z.object({ host: z.string().trim().min(1).max(255), port: z.number().int().min(1).max(65535).default(1433), database: z.string().trim().min(1).max(128), username: z.string().trim().min(1).max(128), password: z.string().min(1).max(1024), encrypt: z.boolean().default(true) });
const connectorSchema = z.object({ connectorType: z.enum(["sql_server", "outlook_shared", "slack_shared", "custom_api"]), displayName: z.string().trim().min(1).max(200), config: z.record(z.string(), z.unknown()) });

function param(value: string | string[]): string {
  return Array.isArray(value) ? value[0] ?? "" : value;
}

function publicUser(user: User) {
  return { id: user.id, email: user.email, displayName: user.displayName, role: user.role, orgId: user.orgId, organization: user.organization, active: user.active, createdAt: user.createdAt, lastLoginAt: user.lastLoginAt };
}

function canAccessOrg(user: User, orgId: string): boolean {
  return user.role === "platform_admin" || (user.role === "org_admin" && user.orgId === orgId);
}

async function orgDetails(orgId: string) {
  const organization = await getOrganization(orgId);
  if (!organization) return null;
  const [users, connectors, systemPrompt, theme] = await Promise.all([getUsersByOrg(orgId), getOrgConnectors(orgId), getSystemPrompt(orgId), getTheme(orgId)]);
  const status = await getConnectorStatus(users.map((user) => user.email));
  return { organization, users: users.map((user) => ({ ...publicUser(user), connectors: status.get(user.email) })), connectors, systemPrompt, theme };
}

export const adminRouter = Router();
adminRouter.use("/api/admin", requireAdmin);

adminRouter.get("/api/admin/organizations", requirePlatformAdmin, async (_req, res, next) => {
  try { res.json({ organizations: await listOrganizations() }); } catch (err) { next(err); }
});

adminRouter.post("/api/admin/organizations", requirePlatformAdmin, async (req, res, next) => {
  try {
    const parsed = orgSchema.safeParse(req.body);
    if (!parsed.success) return void res.status(400).json({ error: z.prettifyError(parsed.error) });
    const admin = res.locals.user as User;
    if (await getOrganizationBySlug(parsed.data.slug)) return void res.status(409).json({ error: `Slug'en "${parsed.data.slug}" er allerede i brug.` });
    res.status(201).json({ organization: await createOrganization(parsed.data.name, parsed.data.slug, parsed.data.plan, admin.id) });
  } catch (err) { next(err); }
});

adminRouter.get("/api/admin/organizations/:id", async (req, res, next) => {
  try {
    const admin = res.locals.user as User;
    if (!idSchema.safeParse(req.params.id).success) return void res.status(400).json({ error: "Ugyldigt organisations-id." });
    if (!canAccessOrg(admin, req.params.id)) return void res.status(403).json({ error: "Ingen adgang til organisationen." });
    const details = await orgDetails(req.params.id);
    if (!details) return void res.status(404).json({ error: "Organisationen findes ikke." });
    res.json(details);
  } catch (err) { next(err); }
});

// Org admin (egen org) eller platform admin bestemmer, hvilke personlige connectors orgens brugere må forbinde.
adminRouter.put("/api/admin/organizations/:id/personal-connectors", async (req, res, next) => {
  try {
    const admin = res.locals.user as User;
    const id = param(req.params.id);
    if (!idSchema.safeParse(id).success) return void res.status(400).json({ error: "Ugyldigt organisations-id." });
    if (!canAccessOrg(admin, id)) return void res.status(403).json({ error: "Ingen adgang til organisationen." });
    const parsed = z.object({ connectors: z.array(z.enum(PERSONAL_CONNECTORS)).max(10) }).safeParse(req.body);
    if (!parsed.success) return void res.status(400).json({ error: `connectors skal være en liste med: ${PERSONAL_CONNECTORS.join(", ")}.` });
    const connectors = await setEnabledPersonalConnectors(id, parsed.data.connectors);
    if (!connectors) return void res.status(404).json({ error: "Organisationen findes ikke." });
    res.json({ connectors });
  } catch (err) { next(err); }
});

// Org admin (egen org) eller platform admin sætter orgens AI-instruktioner, som chat-assistenten får før standard-promptet.
adminRouter.put("/api/admin/organizations/:id/system-prompt", async (req, res, next) => {
  try {
    const admin = res.locals.user as User;
    const id = param(req.params.id);
    if (!idSchema.safeParse(id).success) return void res.status(400).json({ error: "Ugyldigt organisations-id." });
    if (!canAccessOrg(admin, id)) return void res.status(403).json({ error: "Ingen adgang til organisationen." });
    const parsed = z.object({ prompt: z.string().max(MAX_SYSTEM_PROMPT_CHARS) }).safeParse(req.body);
    if (!parsed.success) return void res.status(400).json({ error: `prompt skal være tekst på højst ${MAX_SYSTEM_PROMPT_CHARS} tegn.` });
    const prompt = await setSystemPrompt(id, parsed.data.prompt.trim());
    if (prompt === null) return void res.status(404).json({ error: "Organisationen findes ikke." });
    res.json({ prompt });
  } catch (err) { next(err); }
});

adminRouter.get("/api/admin/organizations/:id/theme", async (req, res, next) => {
  try {
    const admin = res.locals.user as User;
    const id = param(req.params.id);
    if (!idSchema.safeParse(id).success) return void res.status(400).json({ error: "Ugyldigt organisations-id." });
    if (!canAccessOrg(admin, id)) return void res.status(403).json({ error: "Ingen adgang til organisationen." });
    if (!(await getOrganization(id))) return void res.status(404).json({ error: "Organisationen findes ikke." });
    res.json({ theme: await getTheme(id) });
  } catch (err) { next(err); }
});

adminRouter.put("/api/admin/organizations/:id/theme", async (req, res, next) => {
  try {
    const admin = res.locals.user as User;
    const id = param(req.params.id);
    if (!idSchema.safeParse(id).success) return void res.status(400).json({ error: "Ugyldigt organisations-id." });
    if (!canAccessOrg(admin, id)) return void res.status(403).json({ error: "Ingen adgang til organisationen." });
    const theme = await setTheme(id, req.body);
    if (theme === null) return void res.status(404).json({ error: "Organisationen findes ikke." });
    res.json({ theme });
  } catch (err) {
    if (err instanceof Error) return void res.status(400).json({ error: err.message });
    next(err);
  }
});

adminRouter.put("/api/admin/organizations/:id", requirePlatformAdmin, async (req, res, next) => {
  try {
    const parsed = updateOrgSchema.safeParse(req.body);
    if (!idSchema.safeParse(req.params.id).success || !parsed.success) return void res.status(400).json({ error: "Ugyldige data." });
    const organization = await updateOrganization(param(req.params.id), parsed.data);
    res.status(organization ? 200 : 404).json(organization ? { organization } : { error: "Organisationen findes ikke." });
  } catch (err) { next(err); }
});

adminRouter.post("/api/admin/organizations/:orgId/connectors", requirePlatformAdmin, async (req, res, next) => {
  try {
    const parsed = connectorSchema.safeParse(req.body);
    if (!idSchema.safeParse(req.params.orgId).success || !parsed.success) return void res.status(400).json({ error: "Ugyldige connectordata." });
    if (parsed.data.connectorType === "sql_server") {
      const config = sqlConfigSchema.safeParse(parsed.data.config);
      if (!config.success) return void res.status(400).json({ error: z.prettifyError(config.error) });
      const test = await testConnectionConfig(config.data);
      if (!test.success) return void res.status(400).json({ error: `Kunne ikke forbinde: ${test.message}` });
      parsed.data.config = config.data;
    }
    const connector = await addOrgConnector(param(req.params.orgId), parsed.data.connectorType, parsed.data.displayName, parsed.data.config);
    res.status(201).json({ connector: { id: connector.id, orgId: connector.orgId, connectorType: connector.connectorType, displayName: connector.displayName, active: connector.active } });
  } catch (err) { next(err); }
});

adminRouter.delete("/api/admin/organizations/:orgId/connectors/:id", requirePlatformAdmin, async (req, res, next) => {
  try {
    if (!idSchema.safeParse(req.params.id).success) return void res.status(400).json({ error: "Ugyldigt connector-id." });
    const connector = await getOrgConnector(param(req.params.id));
    if (!connector || connector.orgId !== req.params.orgId) return void res.status(404).json({ error: "Connectoren findes ikke." });
    await removeOrgConnector(connector.id);
    res.json({ success: true });
  } catch (err) { next(err); }
});

adminRouter.get("/api/admin/organizations/:orgId/users", async (req, res, next) => {
  try {
    const admin = res.locals.user as User;
    if (!idSchema.safeParse(req.params.orgId).success) return void res.status(400).json({ error: "Ugyldigt organisations-id." });
    if (!canAccessOrg(admin, req.params.orgId)) return void res.status(403).json({ error: "Ingen adgang til organisationen." });
    res.json({ users: (await getUsersByOrg(req.params.orgId)).map(publicUser) });
  } catch (err) { next(err); }
});

adminRouter.post("/api/admin/organizations/:orgId/invite", async (req, res, next) => {
  try {
    const admin = res.locals.user as User;
    if (!idSchema.safeParse(req.params.orgId).success) return void res.status(400).json({ error: "Ugyldigt organisations-id." });
    if (!canAccessOrg(admin, req.params.orgId)) return void res.status(403).json({ error: "Ingen adgang til organisationen." });
    const parsed = inviteSchema.safeParse(req.body);
    if (!parsed.success) return void res.status(400).json({ error: z.prettifyError(parsed.error) });
    const existing = await getUserByEmail(parsed.data.email);
    if (existing && existing.orgId !== req.params.orgId) return void res.status(409).json({ error: "Emailen tilhører allerede en anden organisation." });
    if (existing && !existing.active) return void res.status(409).json({ error: "Brugeren findes, men er deaktiveret." });
    const user = existing ?? await createUser(parsed.data.email, parsed.data.displayName || null, parsed.data.role, admin.id, req.params.orgId);
    const link = await createMagicLink(user.email, "invite");
    // Fallback hvis emailen ikke når frem: linket står i serverloggen og returneres til admin.
    console.log(`Invite link til ${user.email}: ${link}`);
    const organization = await getOrganization(param(req.params.orgId));
    const { sent, error } = await sendMagicLinkEmail(user.email, link, "invite", organization?.name);
    res.json({ link, emailSent: sent, emailError: error, existing: Boolean(existing), user: publicUser(user) });
  } catch (err) { next(err); }
});

adminRouter.get("/api/admin/users", requirePlatformAdmin, async (_req, res, next) => {
  try {
    const users = await listUsers();
    const connectors = await getConnectorStatus(users.map((user) => user.email));
    res.json({ users: users.map((user) => ({ ...publicUser(user), connectors: connectors.get(user.email) })) });
  } catch (err) { next(err); }
});

adminRouter.put("/api/admin/users/:id/role", requirePlatformAdmin, async (req, res, next) => {
  try {
    const parsed = z.object({ role: z.enum(["platform_admin", "org_admin", "user"]) }).safeParse(req.body);
    if (!idSchema.safeParse(req.params.id).success || !parsed.success) return void res.status(400).json({ error: "Ugyldig rolle eller bruger-id." });
    // Forhindrer at den eneste platform admin fjerner sin egen adgang.
    if (req.params.id === (res.locals.user as User).id) return void res.status(400).json({ error: "Du kan ikke ændre din egen rolle." });
    const user = await updateUserRole(param(req.params.id), parsed.data.role);
    res.status(user ? 200 : 404).json(user ? { user: publicUser(user) } : { error: "Brugeren findes ikke." });
  } catch (err) { next(err); }
});

async function setActive(id: string, active: boolean, res: Response): Promise<void> {
  if (!idSchema.safeParse(id).success) return void res.status(400).json({ error: "Ugyldigt bruger-id." });
  const admin = res.locals.user as User;
  const target = await getUserById(id);
  if (!target) return void res.status(404).json({ error: "Brugeren findes ikke." });
  if (admin.role !== "platform_admin" && target.orgId !== admin.orgId) return void res.status(403).json({ error: "Ingen adgang til brugeren." });
  if (!active && id === admin.id) return void res.status(400).json({ error: "Du kan ikke deaktivere dig selv." });
  const user = active ? await activateUser(id) : await deactivateUser(id);
  res.json({ user: user ? publicUser(user) : null });
}

adminRouter.post("/api/admin/users/:id/deactivate", async (req, res, next) => { try { await setActive(req.params.id, false, res); } catch (err) { next(err); } });
adminRouter.post("/api/admin/users/:id/activate", async (req, res, next) => { try { await setActive(req.params.id, true, res); } catch (err) { next(err); } });

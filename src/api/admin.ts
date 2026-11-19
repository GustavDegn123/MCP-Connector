import { Router, type NextFunction, type Request, type Response } from "express";
import multer from "multer";
import * as z from "zod/v4";
import { sendMagicLinkEmail } from "../lib/email.js";
import { createMagicLink } from "../auth/magic-link.js";
import { requireAdmin, requirePlatformAdmin } from "../auth/session.js";
import { addOrgConnector, createOrganization, getAiConfig, getSystemPrompt, setAiConfig, validateAiConfig, type AiConfig, getTheme, MAX_SYSTEM_PROMPT_CHARS, PERSONAL_CONNECTORS, PLANS, DEFAULT_PLAN, PLAN_FEATURES, MAX_BUDGET_OVERRIDE_DKK, getBudgetOverrideDkk, setBudgetOverrideDkk, setEnabledPersonalConnectors, setSystemPrompt, setTheme, getOrgConnector, getOrgConnectors, getOrganization, getOrganizationBySlug, listOrganizations, removeOrgConnector, updateOrganization } from "../db/organizations.js";
import { currentMonthRange, getOrgUsage, getOrgUsageSummary, getPlatformUsageSummary } from "../db/usage.js";
import { getAiUsageReport, listOrganizationNames } from "../db/ai-usage.js";
import { deleteOrgFavicon, deleteOrgLogo, isLogoMimeType, logoContentMatches, MAX_LOGO_BYTES, uploadOrgFavicon, uploadOrgLogo } from "../db/logos.js";
import { testConnectionConfig } from "../connectors/sql/connection.js";
import { activateUser, createUser, deactivateUser, getConnectorStatus, getUserByEmail, getUserById, getUsersByOrg, listUsers, updateUserRole, type User } from "../db/users.js";
import { countConversations } from "../db/conversations.js";
import { deletePersonalConnection } from "../db/connections.js";

const idSchema = z.uuid();
const orgSchema = z.object({ name: z.string().trim().min(1).max(200), slug: z.string().trim().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(100), plan: z.enum(PLANS).default(DEFAULT_PLAN) });
// monthlyBudgetDkk: organisationens eget AI-budget pr. bruger i kr./md; null fjerner overskrivningen (planens budget gælder).
const updateOrgSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  plan: z.enum(PLANS).optional(),
  active: z.boolean().optional(),
  monthlyBudgetDkk: z.number().min(0).max(MAX_BUDGET_OVERRIDE_DKK).nullable().optional(),
});
const inviteSchema = z.object({ email: z.email().max(320), displayName: z.string().trim().max(200).optional(), role: z.enum(["org_admin", "user"]).default("user") });
const sqlConfigSchema = z.object({ host: z.string().trim().min(1).max(255), port: z.number().int().min(1).max(65535).default(1433), database: z.string().trim().min(1).max(128), username: z.string().trim().min(1).max(128), password: z.string().min(1).max(1024), encrypt: z.boolean().default(true) });
const connectorSchema = z.object({ connectorType: z.enum(["sql_server", "outlook_shared", "slack_shared", "custom_api"]), displayName: z.string().trim().min(1).max(200), config: z.record(z.string(), z.unknown()) });

function param(value: string | string[]): string {
  return Array.isArray(value) ? value[0] ?? "" : value;
}

export function publicUser(user: User) {
  return { id: user.id, email: user.email, displayName: user.displayName, role: user.role, orgId: user.orgId, organization: user.organization, active: user.active, createdAt: user.createdAt, lastLoginAt: user.lastLoginAt };
}

export function canAccessOrg(user: User, orgId: string): boolean {
  return user.role === "platform_admin" || (user.role === "org_admin" && user.orgId === orgId);
}

async function orgDetails(orgId: string) {
  const organization = await getOrganization(orgId);
  if (!organization) return null;
  const [users, connectors, systemPrompt, theme, overrideDkk] = await Promise.all([getUsersByOrg(orgId), getOrgConnectors(orgId), getSystemPrompt(orgId), getTheme(orgId), getBudgetOverrideDkk(orgId)]);
  const status = await getConnectorStatus(users.map((user) => user.email));
  // AI-budgettet pr. bruger: planens standard og organisationens eventuelle overskrivning (kr./md).
  const budget = { planDefaultDkk: PLAN_FEATURES[organization.plan].monthlyBudgetDkk, overrideDkk };
  return { organization, users: users.map((user) => ({ ...publicUser(user), connectors: status.get(user.email) })), connectors, systemPrompt, theme, budget };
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

adminRouter.get("/api/admin/organizations/:id", requirePlatformAdmin, async (req, res, next) => {
  try {
    const admin = res.locals.user as User;
    if (!idSchema.safeParse(req.params.id).success) return void res.status(400).json({ error: "Ugyldigt organisations-id." });
    if (!canAccessOrg(admin, param(req.params.id))) return void res.status(403).json({ error: "Ingen adgang til organisationen." });
    const details = await orgDetails(param(req.params.id));
    if (!details) return void res.status(404).json({ error: "Organisationen findes ikke." });
    // Tema og AI-instruktioner styres kun af platform admin; org admin ser dem ikke her.
    if (admin.role !== "platform_admin") {
      const { systemPrompt: _prompt, theme: _theme, ...rest } = details;
      return void res.json(rest);
    }
    res.json(details);
  } catch (err) { next(err); }
});

// Kun platform admin bestemmer, hvilke personlige connectors orgens brugere må forbinde.
adminRouter.put("/api/admin/organizations/:id/personal-connectors", requirePlatformAdmin, async (req, res, next) => {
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

// Kun platform admin sætter orgens AI-instruktioner, som chat-assistenten får før standard-promptet.
adminRouter.put("/api/admin/organizations/:id/system-prompt", requirePlatformAdmin, async (req, res, next) => {
  try {
    const id = param(req.params.id);
    if (!idSchema.safeParse(id).success) return void res.status(400).json({ error: "Ugyldigt organisations-id." });
    const parsed = z.object({ prompt: z.string().max(MAX_SYSTEM_PROMPT_CHARS) }).safeParse(req.body);
    if (!parsed.success) return void res.status(400).json({ error: `prompt skal være tekst på højst ${MAX_SYSTEM_PROMPT_CHARS} tegn.` });
    const prompt = await setSystemPrompt(id, parsed.data.prompt.trim());
    if (prompt === null) return void res.status(404).json({ error: "Organisationen findes ikke." });
    res.json({ prompt });
  } catch (err) { next(err); }
});

// Tema og logo (branding) styres kun af platform admin.
adminRouter.get("/api/admin/organizations/:id/theme", requirePlatformAdmin, async (req, res, next) => {
  try {
    const id = param(req.params.id);
    if (!idSchema.safeParse(id).success) return void res.status(400).json({ error: "Ugyldigt organisations-id." });
    if (!(await getOrganization(id))) return void res.status(404).json({ error: "Organisationen findes ikke." });
    res.json({ theme: await getTheme(id) });
  } catch (err) { next(err); }
});

adminRouter.put("/api/admin/organizations/:id/theme", requirePlatformAdmin, async (req, res, next) => {
  try {
    const id = param(req.params.id);
    if (!idSchema.safeParse(id).success) return void res.status(400).json({ error: "Ugyldigt organisations-id." });
    const theme = await setTheme(id, req.body);
    if (theme === null) return void res.status(404).json({ error: "Organisationen findes ikke." });
    res.json({ theme });
  } catch (err) {
    if (err instanceof Error) return void res.status(400).json({ error: err.message });
    next(err);
  }
});

// Den fulde API key forlader aldrig serveren; admin ser kun de sidste 4 tegn.
function maskedAiConfig({ apiKey, ...rest }: AiConfig) {
  return { ...rest, apiKey: apiKey ? `sk-ant-...${apiKey.slice(-4)}` : "Ikke sat", hasApiKey: Boolean(apiKey) };
}

// Org admin (egen org) ser den maskerede konfiguration; kun platform admin kan ændre den.
adminRouter.get("/api/admin/organizations/:id/ai-config", requirePlatformAdmin, async (req, res, next) => {
  try {
    const id = param(req.params.id);
    if (!idSchema.safeParse(id).success) return void res.status(400).json({ error: "Ugyldigt organisations-id." });
    if (!canAccessOrg(res.locals.user as User, id)) return void res.status(403).json({ error: "Ingen adgang til organisationen." });
    if (!(await getOrganization(id))) return void res.status(404).json({ error: "Organisationen findes ikke." });
    res.json({ aiConfig: maskedAiConfig(await getAiConfig(id)) });
  } catch (err) { next(err); }
});

// Udeladte felter beholder deres værdi; null eller "" fjerner feltet, så platformens default bruges.
adminRouter.put("/api/admin/organizations/:id/ai-config", requirePlatformAdmin, async (req, res, next) => {
  try {
    const id = param(req.params.id);
    if (!idSchema.safeParse(id).success) return void res.status(400).json({ error: "Ugyldigt organisations-id." });
    // Valideringsfejl beskriver kun felterne, aldrig keyens værdi.
    try { validateAiConfig(req.body); } catch (err) { return void res.status(400).json({ error: (err as Error).message }); }
    const config = await setAiConfig(id, req.body);
    if (!config) return void res.status(404).json({ error: "Organisationen findes ikke." });
    res.json({ aiConfig: maskedAiConfig(config) });
  } catch (err) { next(err); }
});

// Perioder i UTC: day = i dag, week = i dag og de 6 foregående dage, month = indeværende kalendermåned.
const USAGE_PERIODS = ["month", "week", "day"] as const;

function usageRange(period: (typeof USAGE_PERIODS)[number], now = new Date()): { start: Date; end: Date } {
  if (period === "month") return currentMonthRange(now);
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (period === "week") start.setUTCDate(start.getUTCDate() - 6);
  return { start, end: now };
}

// Tokens og USD pr. organisation: kun platform admin. Kunderne ser deres forbrug i kroner på Forbrug-siden (GET /api/usage/me).
adminRouter.get("/api/admin/organizations/:id/usage", requirePlatformAdmin, async (req, res, next) => {
  try {
    const admin = res.locals.user as User;
    const id = param(req.params.id);
    if (!idSchema.safeParse(id).success) return void res.status(400).json({ error: "Ugyldigt organisations-id." });
    if (!canAccessOrg(admin, id)) return void res.status(403).json({ error: "Ingen adgang til organisationen." });
    const period = z.enum(USAGE_PERIODS).default("month").safeParse(req.query.period);
    if (!period.success) return void res.status(400).json({ error: `period skal være en af: ${USAGE_PERIODS.join(", ")}.` });
    if (!(await getOrganization(id))) return void res.status(404).json({ error: "Organisationen findes ikke." });
    const { start, end } = usageRange(period.data);
    const [summary, usage] = await Promise.all([getOrgUsageSummary(id), getOrgUsage(id, start, end)]);
    res.json({ period: period.data, summary, usage });
  } catch (err) { next(err); }
});

adminRouter.get("/api/admin/usage/summary", requirePlatformAdmin, async (_req, res, next) => {
  try {
    const [summary, organizations] = await Promise.all([getPlatformUsageSummary(), listOrganizations()]);
    const names = new Map(organizations.map((org) => [org.id, org.name]));
    res.json({
      summary: {
        ...summary,
        organizations: summary.organizations.map((org) => ({ ...org, name: org.orgId ? (names.get(org.orgId) ?? "Ukendt organisation") : "Uden organisation" })),
      },
    });
  } catch (err) { next(err); }
});

// --- AI Usage (kun platform admin) ---
// Præcis token-tracking pr. Anthropic-kald (ai_usage_logs) for alle organisationer: pr. org og måned, opgavetype, dag, model og
// bruger, med filtre på periode, model, organisation og bruger. requirePlatformAdmin, ikke kun requireAdmin: org admins må ikke
// se andre organisationers forbrug eller platformens omkostninger (testet i ai-usage.test.ts).
// from/to er datoer (YYYY-MM-DD, begge med) eller tidspunkter (ISO 8601); uden dem bruges months (de seneste hele måneder).
const MAX_RANGE_DAYS = 400;
const isoDay = /^\d{4}-\d{2}-\d{2}$/;
const instant = z.union([z.string().regex(isoDay), z.iso.datetime({ offset: true })]);
const aiUsageQuerySchema = z
  .object({
    months: z.coerce.number().int().min(1).max(12).default(2),
    from: instant.optional(),
    to: instant.optional(),
    model: z.string().trim().regex(/^[a-z0-9.-]{1,100}$/).optional(),
    orgId: z.uuid().optional(),
    userId: z.uuid().optional(),
  })
  .refine((q) => Boolean(q.from) === Boolean(q.to), "Angiv både from og to.");

// En dato uden klokkeslæt er hele dagen (UTC): from er dagens start, to er dagen efter (eksklusiv).
function periodFrom(from: string, to: string): { start: Date; end: Date } | null {
  const start = new Date(isoDay.test(from) ? `${from}T00:00:00Z` : from);
  const end = new Date(isoDay.test(to) ? `${to}T00:00:00Z` : to);
  if (isoDay.test(to)) end.setUTCDate(end.getUTCDate() + 1);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) return null;
  if (end.getTime() - start.getTime() > MAX_RANGE_DAYS * 86_400_000) return null;
  return { start, end };
}

adminRouter.get("/api/admin/ai-usage", requirePlatformAdmin, async (req, res, next) => {
  try {
    const query = aiUsageQuerySchema.safeParse(req.query);
    if (!query.success) return void res.status(400).json({ error: z.prettifyError(query.error) });
    const { months, from, to, model, orgId, userId } = query.data;
    const period = from && to ? periodFrom(from, to) : undefined;
    if (period === null) return void res.status(400).json({ error: `to skal ligge efter from, og perioden må højst være ${MAX_RANGE_DAYS} dage.` });
    const [report, organizations] = await Promise.all([getAiUsageReport({ ...period, months, model, orgId, userId }), listOrganizationNames()]);
    res.json({ ...report, organizations });
  } catch (err) { next(err); }
});

// --- Logo (Supabase Storage) ---

const logoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_LOGO_BYTES, files: 1 },
}).single("logo");

function receiveLogo(req: Request, res: Response, next: NextFunction): void {
  logoUpload(req, res, (err: unknown) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      return void res.status(400).json({ error: err.code === "LIMIT_FILE_SIZE" ? "Logoet er for stort (max 2 MB)." : "Upload ét billede i feltet \"logo\"." });
    }
    next(err);
  });
}

// Tjekker id før filen modtages; requirePlatformAdmin før den, så uvedkommende ikke kan uploade.
function requireOrgId(req: Request, res: Response, next: NextFunction): void {
  if (!idSchema.safeParse(param(req.params.id)).success) return void res.status(400).json({ error: "Ugyldigt organisations-id." });
  next();
}

adminRouter.post("/api/admin/organizations/:id/logo", requirePlatformAdmin, requireOrgId, receiveLogo, async (req, res, next) => {
  try {
    const id = param(req.params.id);
    const file = req.file;
    if (!file) return void res.status(400).json({ error: "Vælg et billede at uploade." });
    if (!isLogoMimeType(file.mimetype) || !logoContentMatches(file.mimetype, file.buffer)) {
      return void res.status(400).json({ error: "Logoet skal være et PNG-, JPG-, SVG- eller WebP-billede." });
    }
    if (!(await getOrganization(id))) return void res.status(404).json({ error: "Organisationen findes ikke." });
    const logoUrl = await uploadOrgLogo(id, file.mimetype, file.buffer);
    await setTheme(id, { ...(await getTheme(id)), logoUrl });
    res.json({ logoUrl });
  } catch (err) { next(err); }
});

adminRouter.delete("/api/admin/organizations/:id/logo", requirePlatformAdmin, requireOrgId, async (req, res, next) => {
  try {
    const id = param(req.params.id);
    if (!(await getOrganization(id))) return void res.status(404).json({ error: "Organisationen findes ikke." });
    await deleteOrgLogo(id);
    const { logoUrl: _removed, ...theme } = await getTheme(id);
    await setTheme(id, theme);
    res.json({ logoUrl: null });
  } catch (err) { next(err); }
});

// Favicon: samme upload som logoet (feltet "logo"), gemt for sig i temaet som faviconUrl.
adminRouter.post("/api/admin/organizations/:id/favicon", requirePlatformAdmin, requireOrgId, receiveLogo, async (req, res, next) => {
  try {
    const id = param(req.params.id);
    const file = req.file;
    if (!file) return void res.status(400).json({ error: "Vælg et billede at uploade." });
    if (!isLogoMimeType(file.mimetype) || !logoContentMatches(file.mimetype, file.buffer)) {
      return void res.status(400).json({ error: "Ikonet skal være et PNG-, JPG-, SVG- eller WebP-billede." });
    }
    if (!(await getOrganization(id))) return void res.status(404).json({ error: "Organisationen findes ikke." });
    const faviconUrl = await uploadOrgFavicon(id, file.mimetype, file.buffer);
    await setTheme(id, { ...(await getTheme(id)), faviconUrl });
    res.json({ faviconUrl });
  } catch (err) { next(err); }
});

adminRouter.delete("/api/admin/organizations/:id/favicon", requirePlatformAdmin, requireOrgId, async (req, res, next) => {
  try {
    const id = param(req.params.id);
    if (!(await getOrganization(id))) return void res.status(404).json({ error: "Organisationen findes ikke." });
    await deleteOrgFavicon(id);
    const { faviconUrl: _removed, ...theme } = await getTheme(id);
    await setTheme(id, theme);
    res.json({ faviconUrl: null });
  } catch (err) { next(err); }
});

adminRouter.put("/api/admin/organizations/:id", requirePlatformAdmin, async (req, res, next) => {
  try {
    const parsed = updateOrgSchema.safeParse(req.body);
    if (!idSchema.safeParse(req.params.id).success || !parsed.success) return void res.status(400).json({ error: "Ugyldige data." });
    const { monthlyBudgetDkk, ...updates } = parsed.data;
    const id = param(req.params.id);
    const organization = Object.keys(updates).length ? await updateOrganization(id, updates) : await getOrganization(id);
    if (organization && monthlyBudgetDkk !== undefined) await setBudgetOverrideDkk(organization.id, monthlyBudgetDkk);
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

// Fælles for /api/admin/organizations/:orgId/invite og /api/org/invite. Kalderen har tjekket adgang til orgen.
export async function inviteUser(admin: User, orgId: string, body: unknown, res: Response): Promise<void> {
  const parsed = inviteSchema.safeParse(body);
  if (!parsed.success) return void res.status(400).json({ error: z.prettifyError(parsed.error) });
  const existing = await getUserByEmail(parsed.data.email);
  if (existing && existing.orgId !== orgId) return void res.status(409).json({ error: "Emailen tilhører allerede en anden organisation." });
  if (existing && !existing.active) return void res.status(409).json({ error: "Brugeren findes, men er deaktiveret." });
  const user = existing ?? await createUser(parsed.data.email, parsed.data.displayName || null, parsed.data.role, admin.id, orgId);
  const link = await createMagicLink(user.email, "invite");
  // Linket logges aldrig (det giver login); når emailen ikke når frem, returneres det kun til admin.
  const organization = await getOrganization(orgId);
  const { sent, error } = await sendMagicLinkEmail(user.email, link, "invite", organization?.name);
  console.log(sent ? `Invite sent to ${user.email}` : `Invite created for ${user.email} (email ikke sendt; linket er returneret til admin)`);
  res.json({ link, emailSent: sent, emailError: error, existing: Boolean(existing), user: publicUser(user) });
}

adminRouter.post("/api/admin/organizations/:orgId/invite", requirePlatformAdmin, async (req, res, next) => {
  try {
    const admin = res.locals.user as User;
    if (!idSchema.safeParse(req.params.orgId).success) return void res.status(400).json({ error: "Ugyldigt organisations-id." });
    if (!canAccessOrg(admin, param(req.params.orgId))) return void res.status(403).json({ error: "Ingen adgang til organisationen." });
    await inviteUser(admin, param(req.params.orgId), req.body, res);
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

adminRouter.post("/api/admin/users/:id/deactivate", requirePlatformAdmin, async (req, res, next) => { try { await setActive(param(req.params.id), false, res); } catch (err) { next(err); } });
adminRouter.post("/api/admin/users/:id/activate", requirePlatformAdmin, async (req, res, next) => { try { await setActive(param(req.params.id), true, res); } catch (err) { next(err); } });

// Platform admin afbryder en brugers personlige forbindelse (også e-conomic og Dinero, som brugeren ikke selv kan afbryde).
adminRouter.delete("/api/admin/users/:id/connections/:connector", requirePlatformAdmin, async (req, res, next) => {
  try {
    const connector = z.enum(PERSONAL_CONNECTORS).safeParse(req.params.connector);
    if (!idSchema.safeParse(req.params.id).success || !connector.success) return void res.status(400).json({ error: "Ugyldig bruger eller connector." });
    const target = await getUserById(param(req.params.id));
    if (!target) return void res.status(404).json({ error: "Brugeren findes ikke." });
    res.json({ success: true, deleted: await deletePersonalConnection(target.email, connector.data) });
  } catch (err) { next(err); }
});

// Platform-statistik: forbrug denne måned, brugere og samtaler.
const ACTIVE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

adminRouter.get("/api/admin/platform-stats", requirePlatformAdmin, async (_req, res, next) => {
  try {
    const [usage, users, organizations, conversations] = await Promise.all([getPlatformUsageSummary(), listUsers(), listOrganizations(), countConversations()]);
    const since = Date.now() - ACTIVE_WINDOW_MS;
    res.json({
      usage: { month: usage.month, totalTokens: usage.totalTokens, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, apiCalls: usage.apiCalls, estimatedCostUsd: usage.estimatedCostUsd, topTools: usage.topTools },
      users: {
        total: users.length,
        active: users.filter((u) => u.active).length,
        activeLast30Days: users.filter((u) => u.active && u.lastLoginAt && u.lastLoginAt.getTime() >= since).length,
      },
      organizations: { total: organizations.length, active: organizations.filter((o) => o.active).length },
      conversations: { total: conversations },
    });
  } catch (err) { next(err); }
});

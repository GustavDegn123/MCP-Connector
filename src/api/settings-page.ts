import { type NextFunction, type Request, type Response, Router } from "express";
import multer from "multer";
import * as z from "zod/v4";
import { requireOrg } from "../auth/session.js";
import { isLogoMimeType, logoContentMatches, MAX_LOGO_BYTES, uploadOrgLogo } from "../db/logos.js";
import { AUTONOMY_LEVELS, getOrgSettings, MAX_APPROVAL_LIMIT, MAX_DEPARTMENTS, type OrgSettings, saveOrgSettings } from "../db/org-settings.js";
import { getOrganization, getTheme, setTheme, updateOrganization } from "../db/organizations.js";
import { getUsersByOrg, type User } from "../db/users.js";

// Indstillinger-siden (/settings): virksomhedens stamdata, sprog, globale agentgrænser og sikkerhed for den indloggede brugers
// organisation. Alle i organisationen kan se dem; kun administratorer (org_admin, platform_admin) kan ændre dem.
// Navn, CVR, adresse og logo ligger i organizations.theme (som tilbuds-PDF'en bruger); resten i organization_settings.
export const settingsPageRouter = Router();

const requireSettingsOrg = requireOrg("Indstillinger");
const canEdit = (user: User) => user.role === "org_admin" || user.role === "platform_admin";

function requireEditor(_req: Request, res: Response, next: NextFunction): void {
  if (!canEdit(res.locals.user as User)) return void res.status(403).json({ error: "Kun administratorer kan ændre virksomhedens indstillinger." });
  next();
}

const text = (max: number) => z.string().trim().max(max);
const patchSchema = z
  .object({
    company: z
      .object({
        name: text(120).min(1, "Virksomheden skal have et navn."),
        cvr: text(20),
        address: text(300),
        departments: z.array(text(80).min(1)).max(MAX_DEPARTMENTS),
      })
      .partial(),
    language: z.enum(["da", "en"]),
    agents: z
      .object({ approvalLimit: z.number().int().min(0).max(MAX_APPROVAL_LIMIT), autonomy: z.enum(AUTONOMY_LEVELS), defaultApproverId: z.uuid().nullable() })
      .partial(),
    security: z.object({ mfa: z.boolean(), sso: z.boolean(), retention10y: z.boolean() }).partial(),
  })
  .partial();

// Status i brugerlisten: aktiv efter første login, inviteret før, deaktiveret når adgangen er fjernet.
const memberStatus = (u: User) => (!u.active ? "deactivated" : u.lastLoginAt ? "active" : "invited");

async function view(user: User, orgId: string) {
  const [organization, theme, settings, users] = await Promise.all([getOrganization(orgId), getTheme(orgId), getOrgSettings(orgId), getUsersByOrg(orgId)]);
  return {
    canEdit: canEdit(user),
    company: {
      name: theme.companyName?.trim() || organization?.name || "",
      cvr: theme.companyCvr ?? "",
      address: theme.companyAddress ?? "",
      departments: settings.departments,
      logoUrl: theme.logoUrl ?? null,
    },
    language: settings.language,
    agents: settings.agents,
    security: settings.security,
    members: users.map((u) => ({
      id: u.id,
      name: u.displayName || u.email,
      email: u.email,
      role: u.role,
      status: memberStatus(u),
      lastActiveAt: u.lastLoginAt ? u.lastLoginAt.toISOString() : null,
    })),
  };
}

settingsPageRouter.get("/api/settings", requireSettingsOrg, async (_req, res, next) => {
  try {
    res.set("Cache-Control", "private, no-store");
    res.json(await view(res.locals.user as User, res.locals.orgId as string));
  } catch (err) {
    next(err);
  }
});

settingsPageRouter.put("/api/settings", requireSettingsOrg, requireEditor, async (req, res, next) => {
  const user = res.locals.user as User;
  const orgId = res.locals.orgId as string;
  const parsed = patchSchema.safeParse(req.body);
  if (!parsed.success) return void res.status(400).json({ error: z.prettifyError(parsed.error) });
  const patch = parsed.data;
  try {
    const members = await getUsersByOrg(orgId);
    if (patch.agents?.defaultApproverId && !members.some((m) => m.id === patch.agents!.defaultApproverId && m.active)) {
      return void res.status(400).json({ error: "Standardgodkenderen skal være en aktiv bruger i organisationen." });
    }
    // Navn, CVR og adresse i temaet; resten af temaet bevares.
    const company = patch.company;
    if (company && (company.name !== undefined || company.cvr !== undefined || company.address !== undefined)) {
      const theme = await getTheme(orgId);
      if (company.name !== undefined) theme.companyName = company.name;
      if (company.cvr !== undefined) theme.companyCvr = company.cvr || undefined;
      if (company.address !== undefined) theme.companyAddress = company.address || undefined;
      await setTheme(orgId, theme);
      if (company.name !== undefined) await updateOrganization(orgId, { name: company.name });
    }
    if (company?.departments !== undefined || patch.language !== undefined || patch.agents || patch.security) {
      const current = await getOrgSettings(orgId);
      const next: OrgSettings = {
        departments: company?.departments !== undefined ? [...new Set(company.departments)] : current.departments,
        language: patch.language ?? current.language,
        agents: { ...current.agents, ...patch.agents },
        security: { ...current.security, ...patch.security },
      };
      await saveOrgSettings(orgId, next, user.email);
    }
    res.json(await view(user, orgId));
  } catch (err) {
    next(err);
  }
});

const logoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_LOGO_BYTES, files: 1 } }).single("logo");

function receiveLogo(req: Request, res: Response, next: NextFunction): void {
  logoUpload(req, res, (err: unknown) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      return void res.status(400).json({ error: err.code === "LIMIT_FILE_SIZE" ? "Logoet er for stort (max 2 MB)." : 'Upload ét billede i feltet "logo".' });
    }
    next(err);
  });
}

// Logo og dokumentlayout: samme upload som platform-administrationen, for organisationens egne administratorer.
settingsPageRouter.post("/api/settings/logo", requireSettingsOrg, requireEditor, receiveLogo, async (req, res, next) => {
  const orgId = res.locals.orgId as string;
  const file = req.file;
  if (!file) return void res.status(400).json({ error: "Vælg et billede at uploade." });
  if (!isLogoMimeType(file.mimetype) || !logoContentMatches(file.mimetype, file.buffer)) {
    return void res.status(400).json({ error: "Logoet skal være et PNG-, JPG-, SVG- eller WebP-billede." });
  }
  try {
    const logoUrl = await uploadOrgLogo(orgId, file.mimetype, file.buffer);
    await setTheme(orgId, { ...(await getTheme(orgId)), logoUrl });
    res.json({ logoUrl });
  } catch (err) {
    next(err);
  }
});

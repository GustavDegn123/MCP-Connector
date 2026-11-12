import { Router } from "express";
import * as z from "zod/v4";
import { requireSession } from "../auth/session.js";
import { AGENT_DEFINITIONS } from "../config/agents.js";
import { getAgentsOverview } from "../connectors/agents/agents-page.js";
import { getProfile, LANGUAGES, STATUS_FREQUENCIES, updateProfile } from "../db/profile.js";
import { getUsersByOrg, type User } from "../db/users.js";
import { logWarning } from "../lib/log.js";

// Profil-siden (/profile, profile.js): den indloggede brugers egne oplysninger og præferencer. Kun brugerens egen række.
export const profilePageRouter = Router();

const MAX_NAME = 120;
const MAX_TITLE = 120;
const MAX_SIGNATURE = 2000;
const AGENT_SLUGS = AGENT_DEFINITIONS.map((d) => d.slug) as [string, ...string[]];

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .transform((value) => (value ? value : null));

const patchSchema = z
  .object({
    fullName: optionalText(MAX_NAME),
    title: optionalText(MAX_TITLE),
    signature: optionalText(MAX_SIGNATURE),
    language: z.enum(LANGUAGES),
    notifications: z.object({ inApp: z.boolean(), email: z.boolean(), push: z.boolean(), teams: z.boolean() }).partial(),
    agentStatusFrequency: z.enum(STATUS_FREQUENCIES),
    agentUpdates: z.partialRecord(z.enum(AGENT_SLUGS), z.boolean()),
    awayMode: z.boolean(),
    awayDelegateUserId: z.uuid().nullable(),
  })
  .partial();

// Andre aktive brugere i organisationen (stedfortræder).
async function colleaguesOf(user: User) {
  if (!user.orgId) return [];
  return (await getUsersByOrg(user.orgId)).filter((u) => u.active && u.id !== user.id).map((u) => ({ id: u.id, name: u.displayName || u.email, email: u.email }));
}

// Aktive agenter (som på Agenter-siden); fejler opslaget, vises listen tom.
async function activeAgents(user: User) {
  if (!user.orgId) return [];
  try {
    const { agents } = await getAgentsOverview(user, user.orgId);
    return agents.filter((a) => a.status === "active").map((a) => ({ slug: a.slug, name: a.name, tone: a.tone }));
  } catch (err) {
    logWarning("Agenterne til profilen kunne ikke hentes", err);
    return [];
  }
}

profilePageRouter.get("/api/profile", requireSession, async (_req, res, next) => {
  const user = res.locals.user as User;
  try {
    const [profile, agents, colleagues] = await Promise.all([getProfile(user.id), activeAgents(user), colleaguesOf(user)]);
    if (!profile) return void res.status(404).json({ error: "Profilen findes ikke." });
    res.set("Cache-Control", "private, no-store");
    res.json({ profile, agents, colleagues });
  } catch (err) {
    next(err);
  }
});

profilePageRouter.put("/api/profile", requireSession, async (req, res, next) => {
  const user = res.locals.user as User;
  const parsed = patchSchema.safeParse(req.body);
  if (!parsed.success) return void res.status(400).json({ error: z.prettifyError(parsed.error) });
  const patch = parsed.data;
  try {
    // Stedfortræderen skal være en anden aktiv bruger i samme organisation.
    if (patch.awayDelegateUserId) {
      const colleagues = await colleaguesOf(user);
      if (!colleagues.some((c) => c.id === patch.awayDelegateUserId)) return void res.status(400).json({ error: "Stedfortræderen skal være en anden aktiv bruger i jeres organisation." });
    }
    if (patch.agentUpdates) {
      const current = await getProfile(user.id);
      patch.agentUpdates = { ...(current?.agentUpdates ?? {}), ...patch.agentUpdates } as Record<string, boolean>;
    }
    const profile = await updateProfile(user.id, patch as Parameters<typeof updateProfile>[1]);
    if (!profile) return void res.status(404).json({ error: "Profilen findes ikke." });
    res.json({ profile });
  } catch (err) {
    next(err);
  }
});

import { Router, type Response } from "express";
import * as z from "zod/v4";
import { createMagicLink } from "./magic-link.js";
import { requireAdmin } from "./session.js";
import { activateUser, createUser, deactivateUser, getConnectorStatus, getUserByEmail, listUsers, type User } from "./users.js";

const inviteSchema = z.object({
  email: z.email().max(320),
  displayName: z.string().trim().max(200).optional(),
});

const idSchema = z.uuid();

function publicUser(user: User) {
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    role: user.role,
    active: user.active,
    createdAt: user.createdAt,
    lastLoginAt: user.lastLoginAt,
  };
}

export const adminRouter = Router();
adminRouter.use("/api/admin", requireAdmin);

adminRouter.get("/api/admin/users", async (_req, res, next) => {
  try {
    const users = await listUsers();
    const connectors = await getConnectorStatus(users.map((u) => u.email));
    res.json({ users: users.map((u) => ({ ...publicUser(u), connectors: connectors.get(u.email) })) });
  } catch (err) {
    next(err);
  }
});

adminRouter.post("/api/admin/invite", async (req, res, next) => {
  try {
    const parsed = inviteSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Skriv en gyldig email." });
      return;
    }

    const admin = res.locals.user as User;
    const displayName = parsed.data.displayName || null;
    const existing = await getUserByEmail(parsed.data.email);
    if (existing && !existing.active) {
      res.status(409).json({ error: "Brugeren findes, men er deaktiveret. Aktivér brugeren først." });
      return;
    }

    // En eksisterende bruger får bare et nyt link (fx hvis det første udløb).
    const user = existing ?? (await createUser(parsed.data.email, displayName, "user", admin.id));
    const link = await createMagicLink(user.email, "invite");
    res.json({ link, existing: existing !== null, user: publicUser(user) });
  } catch (err) {
    next(err);
  }
});

async function setActive(id: string, active: boolean, res: Response): Promise<void> {
  if (!idSchema.safeParse(id).success) {
    res.status(400).json({ error: "Ugyldigt bruger-id." });
    return;
  }
  const admin = res.locals.user as User;
  if (!active && id === admin.id) {
    // Forhindrer at den sidste admin låser sig selv ude.
    res.status(400).json({ error: "Du kan ikke deaktivere dig selv." });
    return;
  }

  const user = active ? await activateUser(id) : await deactivateUser(id);
  if (!user) {
    res.status(404).json({ error: "Brugeren findes ikke." });
    return;
  }
  res.json({ user: publicUser(user) });
}

adminRouter.post("/api/admin/users/:id/deactivate", async (req, res, next) => {
  try {
    await setActive(req.params.id, false, res);
  } catch (err) {
    next(err);
  }
});

adminRouter.post("/api/admin/users/:id/activate", async (req, res, next) => {
  try {
    await setActive(req.params.id, true, res);
  } catch (err) {
    next(err);
  }
});

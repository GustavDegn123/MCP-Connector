import path from "node:path";
import { fileURLToPath } from "node:url";
import { Router } from "express";
import { getSessionUser } from "../auth/session.js";

// public/ ligger ved siden af både src/ (tsx) og dist/ (node).
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "public");

export const pagesRouter = Router();

// Sider der kræver login sendes videre til /login (magic link).
pagesRouter.get("/chat", async (req, res, next) => {
  try {
    if (!(await getSessionUser(req))) {
      res.redirect("/login");
      return;
    }
    res.sendFile(path.join(PUBLIC_DIR, "chat.html"));
  } catch (err) {
    next(err);
  }
});

pagesRouter.get("/admin", async (req, res, next) => {
  try {
    const user = await getSessionUser(req);
    if (!user) {
      res.redirect("/login");
      return;
    }
    if (user.role !== "platform_admin" && user.role !== "org_admin") {
      res.redirect("/chat?error=admin");
      return;
    }
    res.sendFile(path.join(PUBLIC_DIR, "admin.html"));
  } catch (err) {
    next(err);
  }
});

pagesRouter.get("/login", async (req, res, next) => {
  try {
    if (await getSessionUser(req)) {
      res.redirect("/chat");
      return;
    }
    res.sendFile(path.join(PUBLIC_DIR, "login.html"));
  } catch (err) {
    next(err);
  }
});

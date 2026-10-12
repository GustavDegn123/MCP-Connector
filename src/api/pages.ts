import path from "node:path";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Router } from "express";
import { getSessionUser } from "../auth/session.js";
import { getTheme, type OrganizationTheme } from "../db/organizations.js";
import type { User } from "../db/users.js";
import { activeConnectors } from "../tools/suggestions.js";

// public/ ligger ved siden af både src/ (tsx) og dist/ (node).
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "public");

export const pagesRouter = Router();

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeAttr(value: string): string {
  return escapeHtml(value).replace(/`/g, "&#96;");
}

function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
}

async function themedChatHtml(theme: OrganizationTheme): Promise<string> {
  const companyName = theme.companyName?.trim() || "G&A Consulting";
  const welcomeMessage = theme.welcomeMessage?.trim() || "Hvad kan jeg hjælpe med?";
  const chatPlaceholder = theme.chatPlaceholder?.trim() || "Spørg mig om noget...";
  const logoUrl = theme.logoUrl?.trim() || "";
  const brandHtml = `${logoUrl ? `<img src="${escapeAttr(logoUrl)}" alt="">` : ""}<span id="brand-name">${escapeHtml(companyName)}</span>`;

  const themeScript = `<script>window.__ORG_THEME__=${scriptJson(theme)};try{const t=window.__ORG_THEME__||{};if(t.primaryColor)document.documentElement.style.setProperty("--primary",t.primaryColor);if(t.accentColor)document.documentElement.style.setProperty("--accent",t.accentColor);if(t.headerBg)document.documentElement.style.setProperty("--org-header-bg",t.headerBg);if(t.headerText)document.documentElement.style.setProperty("--org-header-text",t.headerText);}catch{}</script>`;

  return (await readFile(path.join(PUBLIC_DIR, "chat.html"), "utf8"))
    .replace("<title>Chat · G&A Consulting</title>", `<title>Chat · ${escapeHtml(companyName)}</title>`)
    .replace('<a class="logo" href="/chat" id="brand-link"><span id="brand-name">G&A Consulting</span></a>', `<a class="logo" href="/chat" id="brand-link">${brandHtml}</a>`)
    .replace('<p id="welcome-message">Hvad kan jeg hjælpe med?</p>', `<p id="welcome-message">${escapeHtml(welcomeMessage)}</p>`)
    .replace('placeholder="Spørg mig om noget..." aria-label="Besked"', `placeholder="${escapeAttr(chatPlaceholder)}" aria-label="Besked"`)
    .replace("</head>", `${themeScript}\n</head>`);
}

// Velkomstguiden vises, indtil brugeren har gennemført den, men kun så længe intet system er forbundet.
// Fejler opslaget, går brugeren til chatten som før.
async function needsOnboarding(user: User): Promise<boolean> {
  if (user.onboardingCompleted) return false;
  try {
    return (await activeConnectors(user.email)).length === 0;
  } catch (err) {
    console.error("Kunne ikke tjekke onboarding:", err);
    return false;
  }
}

// Landingssiden er flyttet til et separat projekt: "/" sender til chatten, eller til login uden session.
pagesRouter.get("/", async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    res.redirect((await getSessionUser(req)) ? "/chat" : "/login");
  } catch (err) {
    next(err);
  }
});

// Sider der kræver login sendes videre til /login (magic link).
pagesRouter.get("/chat", async (req, res, next) => {
  try {
    const user = await getSessionUser(req);
    if (!user) {
      res.redirect("/login");
      return;
    }
    res.set("Cache-Control", "no-store");
    if (await needsOnboarding(user)) {
      res.redirect("/onboarding");
      return;
    }
    res.type("html").send(await themedChatHtml(user.orgId ? await getTheme(user.orgId) : {}));
  } catch (err) {
    next(err);
  }
});

// Velkomstguiden: vises automatisk første gang (se /chat) og kan altid åbnes igen for at forbinde flere systemer.
pagesRouter.get(["/onboarding", "/onboarding.html"], async (req, res, next) => {
  try {
    if (!(await getSessionUser(req))) {
      res.redirect("/login");
      return;
    }
    res.set("Cache-Control", "no-store");
    res.sendFile(path.join(PUBLIC_DIR, "onboarding.html"));
  } catch (err) {
    next(err);
  }
});

// Indstillinger for alle indloggede brugere; sektionerne vises efter rolle (og API'et tjekker rollen igen).
pagesRouter.get(["/settings", "/settings.html"], async (req, res, next) => {
  try {
    if (!(await getSessionUser(req))) {
      res.redirect("/login");
      return;
    }
    res.set("Cache-Control", "no-store");
    res.sendFile(path.join(PUBLIC_DIR, "settings.html"));
  } catch (err) {
    next(err);
  }
});

// Den gamle admin-side er en del af indstillingerne nu; bogmærker sendes videre.
pagesRouter.get(["/admin", "/admin.html"], async (req, res, next) => {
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
    res.redirect(user.role === "platform_admin" ? "/settings#all-orgs" : "/settings#users");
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

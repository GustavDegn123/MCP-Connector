import path from "node:path";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Router } from "express";
import { deviceLogin } from "../auth/device.js";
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

// Lyst/mørkt gemmes i browseren pr. bruger; nøglen sættes på <html>, så theme-init.js kan læse den før første paint.
function withThemeKey(html: string, user: User): string {
  return html.replace('<html lang="da" data-theme="light">', `<html lang="da" data-theme="light" data-theme-key="theme:${escapeAttr(user.id)}">`);
}

async function userPage(file: string, user: User): Promise<string> {
  return withThemeKey(await readFile(path.join(PUBLIC_DIR, file), "utf8"), user);
}

async function themedChatHtml(theme: OrganizationTheme, user: User): Promise<string> {
  // Sidebarens mærke og navn er organisationens; fanetitlen er altid produktets (Absalo). Velkomst og placeholder sætter chat-core.js.
  const companyName = theme.companyName?.trim() || "ABSALO";
  const logoUrl = theme.logoUrl?.trim() || "";
  // Ikonet i browserfanen: orgens favicon, ellers dens logo, ellers standardikonet i chat.html.
  const faviconUrl = theme.faviconUrl?.trim() || logoUrl;
  // Lille mærke i sidebaren: logoet, ellers forbogstavet i orgens navn.
  const brandMark = logoUrl ? `<img src="${escapeAttr(logoUrl)}" alt="">` : escapeHtml(companyName.charAt(0).toUpperCase());
  const brandHtml = `<span class="brand-mark${logoUrl ? " has-logo" : ""}" id="brand-mark" aria-hidden="true">${brandMark}</span><span id="brand-name">${escapeHtml(companyName)}</span>`;

  // Platformens farver er neutrale (layout.css); orgen styrer kun primærfarven (accent-bjælke og send-knap).
  const themeScript = `<script>window.__ORG_THEME__=${scriptJson(theme)};try{const t=window.__ORG_THEME__||{};if(t.primaryColor){document.documentElement.style.setProperty("--primary",t.primaryColor);document.documentElement.style.setProperty("--org-primary",t.primaryColor);}if(t.accentColor){document.documentElement.style.setProperty("--org-accent",t.accentColor);}}catch(e){console.warn("Organisationens farver kunne ikke anvendes:",e)}</script>`;

  return (await userPage("chat.html", user))
    .replace(
      '<a class="brand" href="/chat#chat" id="brand-link"><span class="brand-mark" id="brand-mark" aria-hidden="true">A</span><span id="brand-name">ABSALO</span></a>',
      `<a class="brand" href="/chat#chat" id="brand-link">${brandHtml}</a>`,
    )
    .replace(
      '<img class="welcome-logo" id="welcome-logo" alt="" hidden>',
      logoUrl ? `<img class="welcome-logo" id="welcome-logo" src="${escapeAttr(logoUrl)}" alt="${escapeAttr(companyName)}">` : '<img class="welcome-logo" id="welcome-logo" alt="" hidden>',
    )
    .replace(/<link rel="icon" href="[^"]*">/, (tag) => (faviconUrl ? `<link rel="icon" href="${escapeAttr(faviconUrl)}">` : tag))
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
    res.type("html").send(await themedChatHtml(user.orgId ? await getTheme(user.orgId) : {}, user));
  } catch (err) {
    next(err);
  }
});

// Overblik er et modul i platformen (chat.html#overview); /overview er en genvej til det. ?tab=quotes åbner Tilbud-fanen.
pagesRouter.get(["/overview", "/overview.html"], (req, res) => {
  res.set("Cache-Control", "no-store");
  res.redirect(req.query.tab === "quotes" ? "/chat#overview/tilbud" : "/chat#overview");
});

// Tilbudssiden: ét tilbud (henvendelsens eller tilbuddets id) med gennemgang, mængder og pris, underentreprenører, brev og
// godkendelse. Data hentes af quotes.js fra GET /api/quotes/:id.
pagesRouter.get("/quotes/:id", async (req, res, next) => {
  try {
    const user = await getSessionUser(req);
    if (!user) {
      res.redirect("/login");
      return;
    }
    res.set("Cache-Control", "no-store");
    res.type("html").send(await userPage("quotes.html", user));
  } catch (err) {
    next(err);
  }
});

// Projekter er et modul i platformen (chat.html#projects); /projects og /projects/:id er genveje til oversigten og ét projekt.
pagesRouter.get(["/projects", "/projects/:id"], (req, res) => {
  res.set("Cache-Control", "no-store");
  const id = typeof req.params.id === "string" ? req.params.id : "";
  res.redirect(id ? `/chat#projects/${encodeURIComponent(id)}` : "/chat#projects");
});

// Intelligens (vidensbasen) er et modul i platformen (chat.html#intelligens); /intelligens er en genvej til det, og den gamle
// Dokumenter-side (/documents) sendes også dertil.
pagesRouter.get(["/intelligens", "/intelligence", "/documents"], (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.redirect("/chat#intelligens");
});

// Agenter er et modul i platformen (chat.html#agents); /agents og /agents/:slug er genveje til oversigten og én agent.
pagesRouter.get(["/agents", "/agents/:slug"], (req, res) => {
  res.set("Cache-Control", "no-store");
  const slug = typeof req.params.slug === "string" ? req.params.slug : "";
  res.redirect(slug ? `/chat#agents/${encodeURIComponent(slug)}` : "/chat#agents");
});

// Integrationer er et modul i platformen (chat.html#integrations); /integrations er en genvej til det.
pagesRouter.get(["/integrations", "/integrations.html"], (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.redirect("/chat#integrations");
});

// Godkendelser er et modul i platformen (chat.html#approvals); /approvals er en genvej til det, fx fra en notifikationsmail.
pagesRouter.get(["/approvals", "/approvals.html"], (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.redirect("/chat#approvals");
});

// Velkomstguiden: vises automatisk første gang (se /chat) og kan altid åbnes igen for at forbinde flere systemer.
pagesRouter.get(["/onboarding", "/onboarding.html"], async (req, res, next) => {
  try {
    const user = await getSessionUser(req);
    if (!user) {
      res.redirect("/login");
      return;
    }
    res.set("Cache-Control", "no-store");
    res.type("html").send(await userPage("onboarding.html", user));
  } catch (err) {
    next(err);
  }
});

// Profilen: den indloggede brugers egne oplysninger og præferencer (profile.js, /api/profile).
pagesRouter.get(["/profile", "/profile.html"], async (req, res, next) => {
  try {
    const user = await getSessionUser(req);
    if (!user) {
      res.redirect("/login");
      return;
    }
    res.set("Cache-Control", "no-store");
    res.type("html").send(await userPage("profile.html", user));
  } catch (err) {
    next(err);
  }
});

// Indstillinger for alle indloggede brugere; sektionerne vises efter rolle (og API'et tjekker rollen igen).
pagesRouter.get(["/settings", "/settings.html"], async (req, res, next) => {
  try {
    const user = await getSessionUser(req);
    if (!user) {
      res.redirect("/login");
      return;
    }
    res.set("Cache-Control", "no-store");
    res.type("html").send(await userPage("settings.html", user));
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

// En registreret enhed (device_token-cookien) logges ind og sendes til chatten, før login-siden vises.
pagesRouter.get("/login", deviceLogin, async (req, res, next) => {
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

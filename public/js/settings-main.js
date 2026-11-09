// Indstillingernes indgang (settings.html): sektioner efter rolle, navigation via URL-hash, org-kontekst for platform admin og opstart.

import { loadAppearance, loadProfile, loadSubscription } from "./settings-profile.js";
import { loadApi, loadOrganization } from "./settings-branding.js";
import { loadPlatformStats, loadUsage } from "./settings-usage.js";
import { loadAllUsers, loadOrganizations, loadOrgUsers } from "./settings-users.js";
import { $, api, el, isAdmin, isPlatformAdmin, notify, state } from "./settings-common.js";
import { connectionResult, loadConnections, refreshMe } from "./settings-connections.js";
// =====================================================================
// Navigation: sektioner efter rolle, valgt via URL-hash (ingen page reload)
// =====================================================================

const SECTIONS = {
  profile: { role: "user", title: "Profil", load: loadProfile },
  connections: { role: "user", title: "Forbindelser", load: loadConnections },
  appearance: { role: "user", title: "Udseende", load: loadAppearance },
  subscription: { role: "user", title: "Abonnement", load: loadSubscription },
  support: { role: "user", title: "Support & feedback", load: async () => {} },
  // Branding og AI-instruktioner styres kun af platform admin (API'et tjekker det også).
  organization: { role: "platform", org: true, title: "Organisation", load: loadOrganization },
  users: { role: "admin", org: true, title: "Brugere", load: loadOrgUsers },
  // Org admins ser brugere (read-only) og forbrug; connectors, MCP og AI-konfiguration styres af platform admin.
  api: { role: "platform", org: true, title: "API & integrationer", load: loadApi },
  usage: { role: "admin", org: true, title: "Forbrug", load: loadUsage },
  "all-orgs": { role: "platform", title: "Alle organisationer", load: loadOrganizations },
  "all-users": { role: "platform", title: "Alle brugere", load: loadAllUsers },
  "platform-stats": { role: "platform", title: "Platform-statistik", load: loadPlatformStats },
};

function allowed(key) {
  const section = SECTIONS[key];
  if (!section) return false;
  if (section.role === "platform") return isPlatformAdmin();
  if (section.role === "admin") return isAdmin();
  return true;
}

function showSection(key) {
  if (!allowed(key)) key = "profile";
  const changed = key !== state.currentSection;
  state.currentSection = key;
  for (const name of Object.keys(SECTIONS)) $(`section-${name}`).hidden = name !== key;
  for (const link of document.querySelectorAll(".settings-nav a[data-section]")) {
    if (link.dataset.section === key) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  document.title = `${SECTIONS[key].title} · ${APP_NAME}`;
  if (changed) notify("");
  setNavOpen(false);

  const section = SECTIONS[key];
  const root = $(`section-${key}`);
  if (section.org) {
    const hasOrg = Boolean(state.contextOrgId);
    root.querySelectorAll("[data-needs-org]").forEach((n) => (n.hidden = hasOrg));
    root.querySelectorAll("[data-org-content]").forEach((n) => (n.hidden = !hasOrg));
    if (!hasOrg) return;
  }
  section.load().catch((err) => notify(err.message));
  if (changed) $("main").scrollTo({ top: 0 });
}

function sectionFromHash() {
  return decodeURIComponent(window.location.hash.slice(1)) || "profile";
}

window.addEventListener("hashchange", () => showSection(sectionFromHash()));

function setNavOpen(open) {
  $("app").classList.toggle("nav-open", open);
  $("menu").setAttribute("aria-expanded", String(open));
}
$("menu").addEventListener("click", () => setNavOpen(!$("app").classList.contains("nav-open")));
$("backdrop").addEventListener("click", () => setNavOpen(false));
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && $("app").classList.contains("nav-open")) setNavOpen(false);
});

// --- Org-kontekst (platform admin vælger en organisation) ---

const ORG_CONTEXT_KEY = "settings-org";

export async function loadOrgContextOptions(selectedId) {
  const { organizations } = await api("/api/admin/organizations");
  const select = $("org-context-select");
  select.replaceChildren(
    el("option", { value: "", textContent: "Vælg organisation…" }),
    ...organizations.map((org) => el("option", { value: org.id, textContent: org.active ? org.name : `${org.name} (inaktiv)` })),
  );
  select.value = organizations.some((o) => o.id === selectedId) ? selectedId : "";
  return select.value || null;
}

function setContextOrg(id) {
  state.contextOrgId = id || null;
  try {
    if (state.contextOrgId) sessionStorage.setItem(ORG_CONTEXT_KEY, state.contextOrgId);
    else sessionStorage.removeItem(ORG_CONTEXT_KEY);
  } catch (err) { console.warn("Org-konteksten kunne ikke gemmes:", err); }
  if (isPlatformAdmin()) $("org-context-select").value = state.contextOrgId || "";
}

// Skifter til en organisation og åbner dens org-side.
export function openOrgContext(id) {
  setContextOrg(id);
  if (window.location.hash === "#organization") showSection("organization");
  else window.location.hash = "organization";
}

$("org-context-select").addEventListener("change", (event) => {
  setContextOrg(event.target.value);
  if (SECTIONS[state.currentSection]?.org) showSection(state.currentSection);
});

// =====================================================================
// Start: hent brugeren og vis sektioner efter rolle
// =====================================================================

(async function start() {
  try {
    await refreshMe();
  } catch (err) {
    console.warn("Indstillinger kunne ikke hentes:", err);
    notify(err.message);
    return;
  }

  applyOrgColors(state.me.theme || {});
  applyOrgFavicon(state.me.theme || {});
  const companyName = state.me.theme?.companyName?.trim();
  if (companyName) $("brand-name").textContent = companyName;
  if (state.me.theme?.logoUrl?.trim()) $("brand-link").prepend(el("img", { src: state.me.theme.logoUrl.trim(), alt: "" }));
  initUserMenu(state.me);

  document.querySelector('[data-role="admin"]').hidden = !isAdmin();
  document.querySelector('[data-role="platform"]').hidden = !isPlatformAdmin();
  for (const link of document.querySelectorAll(".settings-nav a[data-section]")) link.hidden = !allowed(link.dataset.section);
  // Kun platform admin redigerer stamdata, AI-konfiguration og delte connectors; API'et tjekker det også.
  for (const node of document.querySelectorAll("[data-platform-only]")) node.hidden = !isPlatformAdmin();
  if (!isPlatformAdmin()) {
    for (const field of $("ai-config").elements) field.disabled = true;
    $("ai-config-hint").textContent = "Administreres af platformen. Kontakt os for at ændre model eller API-nøgle.";
    $("shared-hint").textContent = "Delte forbindelser administreres af platformen. Kontakt os for ændringer.";
  }

  if (isPlatformAdmin()) {
    $("org-context").hidden = false;
    let saved = null;
    try { saved = sessionStorage.getItem(ORG_CONTEXT_KEY); } catch (err) { console.warn("Gemt org-kontekst kunne ikke læses:", err); }
    try {
      setContextOrg(await loadOrgContextOptions(saved || state.me.organization?.id));
    } catch (err) {
      console.warn("Org-konteksten kunne ikke skiftes:", err);
      notify(err.message);
    }
  } else if (state.me.role === "org_admin") {
    state.contextOrgId = state.me.organization?.id || null;
    for (const node of document.querySelectorAll("[data-needs-org]")) node.textContent = "Din bruger er ikke tilknyttet en organisation.";
  }

  const result = connectionResult();
  showSection(sectionFromHash());
  if (result) notify(result[1], result[0]);
})();

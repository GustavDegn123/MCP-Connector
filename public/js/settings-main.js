// Indstillingernes indgang (settings.html): faner med sektioner efter rolle, navigation via URL-hash, org-kontekst for platform admin og opstart.

import { loadAppearance, loadSubscription } from "./settings-profile.js";
import { loadAgentLimits, loadCompany, loadLanguage, loadMembers, loadRoles, loadSecurity, showMembers } from "./settings-org.js";
import { loadApi, loadOrganization } from "./settings-branding.js";
import { loadPlatformStats, loadUsage } from "./settings-usage.js";
import { loadAiUsage } from "./settings-ai-usage.js";
import { loadAllUsers, loadOrganizations, loadOrgUsers } from "./settings-users.js";
import { $, api, el, isAdmin, isPlatformAdmin, notify, state } from "./settings-common.js";
import { connectionResult, loadConnections, refreshMe } from "./settings-connections.js";
// =====================================================================
// Faner: hver fane viser en eller flere sektioner efter rolle, valgt via URL-hash (ingen page reload).
// Profilen har sin egen side (/profile).
// =====================================================================

const SECTIONS = {
  company: { role: "user", load: loadCompany },
  // Branding og AI-instruktioner styres kun af platform admin (API'et tjekker det også).
  organization: { role: "platform", org: true, load: loadOrganization },
  users: { role: "admin", org: true, load: loadOrgUsers },
  // Brugere uden administratoradgang ser en enkel liste; administratorer har den fulde brugeradministration ovenfor.
  members: { role: "user", when: showMembers, load: loadMembers },
  roles: { role: "user", load: loadRoles },
  language: { role: "user", load: loadLanguage },
  appearance: { role: "user", load: loadAppearance },
  "agent-limits": { role: "user", load: loadAgentLimits },
  templates: { role: "user", load: async () => {} },
  security: { role: "user", load: loadSecurity },
  plan: { role: "user", load: async () => {} },
  subscription: { role: "user", load: loadSubscription },
  // Brugerens eget forbrug i kroner (og tilbud på starter); ingen tokens eller USD. Alle brugere ser deres eget.
  usage: { role: "user", load: loadUsage },
  support: { role: "user", load: async () => {} },
  connections: { role: "user", load: loadConnections },
  // Org admins ser brugere (read-only); connectors, MCP og AI-konfiguration styres af platform admin.
  api: { role: "platform", org: true, load: loadApi },
  "all-orgs": { role: "platform", load: loadOrganizations },
  "all-users": { role: "platform", load: loadAllUsers },
  "platform-stats": { role: "platform", load: loadPlatformStats },
  // Token-tracking pr. AI-kald for alle organisationer (kun platform admin; GET /api/admin/ai-usage kræver det også).
  "ai-usage": { role: "platform", load: loadAiUsage },
};

const TABS = [
  { key: "virksomhed", label: "Virksomhed", sections: ["company", "organization"] },
  { key: "brugere", label: "Brugere og roller", sections: ["users", "members", "roles"] },
  { key: "sprog", label: "Sprog og region", sections: ["language", "appearance"] },
  { key: "agenter", label: "Agenter", sections: ["agent-limits"] },
  { key: "skabeloner", label: "Projektskabeloner", sections: ["templates"] },
  { key: "sikkerhed", label: "Sikkerhed", sections: ["security"] },
  { key: "abonnement", label: "Abonnement", sections: ["plan", "subscription", "usage", "support"] },
  { key: "forbindelser", label: "Forbindelser og AI", sections: ["connections", "api"] },
  { key: "platform", label: "Platform", sections: ["all-orgs", "all-users", "platform-stats"] },
  { key: "ai-usage", label: "AI Usage", sections: ["ai-usage"] },
];
// Gamle adresser (fra den tidligere venstremenu) peger på deres fane.
const ALIASES = {
  organization: "virksomhed",
  users: "brugere",
  appearance: "sprog",
  subscription: "abonnement",
  support: "abonnement",
  usage: "abonnement",
  connections: "forbindelser",
  api: "forbindelser",
  "all-orgs": "platform",
  "all-users": "platform",
  "platform-stats": "platform",
};

function allowed(key) {
  const section = SECTIONS[key];
  if (!section) return false;
  if (section.when && !section.when()) return false;
  if (section.role === "platform") return isPlatformAdmin();
  if (section.role === "admin") return isAdmin();
  return true;
}

const tabAllowed = (tab) => tab.sections.some(allowed);

function renderTabs() {
  $("settings-tabs").replaceChildren(
    ...TABS.filter(tabAllowed).map((tab) => {
      const link = el("a", { className: "settings-tab", href: `#${tab.key}`, textContent: tab.label, id: `settings-tab-${tab.key}` });
      link.setAttribute("role", "tab");
      link.setAttribute("aria-selected", String(tab.key === state.currentSection));
      return link;
    }),
  );
}

function showTab(key) {
  let tab = TABS.find((t) => t.key === key);
  if (!tab || !tabAllowed(tab)) tab = TABS[0];
  const changed = tab.key !== state.currentSection;
  state.currentSection = tab.key;
  renderTabs();
  document.title = `${tab.label} · Indstillinger · ${APP_NAME}`;
  if (changed) notify("");

  const hasOrg = Boolean(state.contextOrgId);
  for (const [name, section] of Object.entries(SECTIONS)) {
    const root = $(`section-${name}`);
    const visible = tab.sections.includes(name) && allowed(name);
    root.hidden = !visible;
    if (!visible) continue;
    if (section.org) {
      root.querySelectorAll("[data-needs-org]").forEach((n) => (n.hidden = hasOrg));
      root.querySelectorAll("[data-org-content]").forEach((n) => (n.hidden = !hasOrg));
      if (!hasOrg) continue;
    }
    section.load().catch((err) => notify(err.message));
  }
  if (changed) $("main").scrollTo({ top: 0 });
}

function tabFromHash() {
  const raw = decodeURIComponent(window.location.hash.slice(1));
  // Profilen er flyttet til sin egen side.
  if (raw === "profile") {
    window.location.replace("/profile");
    return null;
  }
  return ALIASES[raw] ?? (raw || TABS[0].key);
}

window.addEventListener("hashchange", () => {
  const key = tabFromHash();
  if (key) showTab(key);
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
  if (window.location.hash === "#virksomhed") showTab("virksomhed");
  else window.location.hash = "virksomhed";
}

$("org-context-select").addEventListener("change", (event) => {
  setContextOrg(event.target.value);
  showTab(state.currentSection);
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

  // Kun platform admin redigerer stamdata, AI-konfiguration og delte connectors; API'et tjekker det også.
  for (const node of document.querySelectorAll("[data-platform-only]")) node.hidden = !isPlatformAdmin();
  if (!isPlatformAdmin()) {
    for (const field of $("ai-config").elements) field.disabled = true;
    $("ai-config-hint").textContent = "Administreres af platformen. Kontakt os for ændringer.";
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
  const tab = tabFromHash();
  if (tab) showTab(tab);
  if (result) notify(result[1], result[0]);
})();

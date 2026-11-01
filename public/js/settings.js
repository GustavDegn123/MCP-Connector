const $ = (id) => document.getElementById(id);
const ROLE_NAMES = { platform_admin: "Platform admin", org_admin: "Org admin", user: "Bruger" };
const PLAN_NAMES = { trial: "Trial", starter: "Starter", professional: "Professional", enterprise: "Enterprise" };
const CONNECTOR_NAMES = { sql_server: "SQL Server", outlook_shared: "Delt Outlook", slack_shared: "Delt Slack", custom_api: "Custom API" };
const DEFAULT_THEME = {
  companyName: "G&A",
  logoUrl: "",
  primaryColor: "#6b9e8a",
  accentColor: "#6b9e8a",
  headerBg: "#ffffff",
  headerText: "#111827",
  welcomeMessage: "Hvad kan jeg hjælpe med?",
  chatPlaceholder: "Spørg mig om noget...",
};
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/svg+xml", "image/webp"];
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const dateFormat = new Intl.DateTimeFormat("da-DK", { dateStyle: "medium", timeStyle: "short" });
const shortDateFormat = new Intl.DateTimeFormat("da-DK", { dateStyle: "medium" });

let me = null;
// Organisationen som org-sektionerne arbejder på: org admins egen, platform admins valgte.
let contextOrgId = null;
let currentSection = null;
const isPlatformAdmin = () => me?.role === "platform_admin";
const isAdmin = () => me?.role === "platform_admin" || me?.role === "org_admin";

// --- Hjælpere (alt indhold sættes som tekst, aldrig som HTML) ---

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  Object.assign(node, props);
  node.append(...children.filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

function notify(text, kind = "error") {
  const notice = $("notice");
  notice.className = kind === "success" ? "notice success" : "notice";
  notice.textContent = text || "";
  notice.hidden = !text;
  if (text) notice.scrollIntoView({ block: "nearest" });
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: options.body instanceof FormData ? options.headers : { "Content-Type": "application/json", ...(options.headers || {}) },
  });
  if (res.status === 401) {
    window.location.href = "/login";
    throw new Error("Ikke logget ind");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Noget gik galt (${res.status}).`);
  return data;
}

// Kører en handling med knappen deaktiveret og viser fejl i stedet for at sluge dem.
async function run(button, action) {
  if (button) button.disabled = true;
  try {
    await action();
  } catch (err) {
    console.warn("Handlingen fejlede:", err);
    notify(err.message);
  } finally {
    if (button && button.isConnected) button.disabled = false;
  }
}

const orgQuery = () => `orgId=${encodeURIComponent(contextOrgId)}`;
const orgPath = (suffix = "") => `/api/admin/organizations/${encodeURIComponent(contextOrgId)}${suffix}`;

async function copyToClipboard(input, button) {
  try {
    await navigator.clipboard.writeText(input.value);
  } catch (err) {
    // Clipboard-API'et er ikke tilgængeligt (fx uden https): den gamle kopiermetode bruges i stedet.
    console.warn("Clipboard-API'et fejlede; bruger execCommand:", err);
    input.select();
    document.execCommand("copy");
  }
  button.textContent = "Kopieret";
}

function validImage(file) {
  if (!IMAGE_TYPES.includes(file.type)) return notify("Billedet skal være PNG, JPG, SVG eller WebP."), false;
  if (file.size > MAX_IMAGE_BYTES) return notify("Billedet er for stort (max 2 MB)."), false;
  return true;
}

function statusEl(active, on = "Aktiv", off = "Inaktiv") {
  return el("span", { className: active ? "status on" : "status", textContent: active ? on : off });
}

function lastLoginCell(user) {
  return el("td", {
    textContent: user.lastLoginAt ? dateFormat.format(new Date(user.lastLoginAt)) : "Aldrig",
    className: user.lastLoginAt ? "" : "muted",
  });
}

function userCell(user) {
  const isMe = user.email === me.email;
  return el(
    "td",
    {},
    el("strong", { textContent: user.displayName || user.email }),
    isMe ? el("span", { className: "muted", textContent: " (dig)" }) : null,
    user.displayName ? el("div", { className: "muted", textContent: user.email }) : null,
  );
}

// Forbindelses-chips for en bruger. Med user og onChange (kun platform admin) får forbundne personlige
// connectors en ×-knap, der afbryder brugerens forbindelse.
function connectorChips(c, user, onChange) {
  const chip = (key, label, on, title) => {
    const node = el("span", { className: on ? "chip on" : "chip", title }, connectorIcon(key || "sql", 14), label);
    if (on && key && user && onChange && isPlatformAdmin()) {
      const remove = el("button", { type: "button", className: "chip-remove", textContent: "×", title: `Afbryd ${label} for ${user.email}`, ariaLabel: `Afbryd ${label} for ${user.email}` });
      remove.addEventListener("click", () => {
        if (!confirm(`Afbryd ${label} for ${user.email}? Brugerens tokens/nøgle slettes, og brugeren skal forbinde igen.`)) return;
        run(remove, async () => {
          await api(`/api/admin/users/${encodeURIComponent(user.id)}/connections/${key}`, { method: "DELETE" });
          notify(`${label} er afbrudt for ${user.email}.`, "success");
          await onChange();
        });
      });
      node.append(remove);
    }
    return node;
  };
  const sql = c?.sql || {};
  return el(
    "div",
    { className: "connectors" },
    chip("outlook", "Outlook", c?.outlook, c?.outlook ? "Forbundet" : "Ikke forbundet"),
    chip("slack", "Slack", c?.slack?.connected, c?.slack?.connected ? `Forbundet: ${c.slack.teamName || "workspace"}` : "Ikke forbundet"),
    chip("google", "Google", c?.google?.connected, c?.google?.connected ? "Forbundet" : "Ikke forbundet"),
    chip("economic", "e-conomic", c?.economic?.connected, c?.economic?.connected ? `Forbundet: ${c.economic.companyName || "e-conomic"}` : "Ikke forbundet"),
    chip("dinero", "Dinero", c?.dinero?.connected, c?.dinero?.connected ? `Forbundet: ${c.dinero.organizationName || "Dinero"}` : "Ikke forbundet"),
    chip(null, sql.shared ? "SQL · delt" : "SQL", sql.shared || sql.personal, sql.shared ? `Delt: ${sql.sharedName || "SQL Server"}` : sql.personal ? "Personlig forbindelse" : "Ingen"),
  );
}

function toggleActiveButton(user, onDone) {
  const isMe = user.email === me.email;
  const button = el("button", {
    type: "button",
    className: user.active ? "secondary small" : "small",
    textContent: user.active ? "Deaktiver" : "Aktiver",
    disabled: isMe && user.active,
    title: isMe && user.active ? "Du kan ikke deaktivere dig selv" : "",
  });
  button.addEventListener("click", () => {
    if (user.active && !confirm(`Deaktiver ${user.email}? Brugeren logges ud med det samme.`)) return;
    run(button, async () => {
      await api(`/api/admin/users/${encodeURIComponent(user.id)}/${user.active ? "deactivate" : "activate"}`, { method: "POST" });
      notify("");
      await onDone();
    });
  });
  return button;
}

// --- Forbrugsformattering ---

const numberFormat = new Intl.NumberFormat("da-DK");
const compactFormat = new Intl.NumberFormat("da-DK", { notation: "compact", maximumFractionDigits: 1 });
const usdFormat = new Intl.NumberFormat("da-DK", { style: "currency", currency: "USD", minimumFractionDigits: 2 });
const dayFormat = new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short", timeZone: "UTC" });
const formatTokens = (n) => (n >= 10000 ? compactFormat.format(n) : numberFormat.format(n));
const formatUsd = (n) => usdFormat.format(n);

function stat(label, value, note) {
  return el("div", { className: "stat" }, el("small", { textContent: label }), el("strong", { textContent: value }), note ? el("span", { textContent: note }) : null);
}

function toolList(target, tools) {
  target.replaceChildren(
    ...(tools.length
      ? tools.map((t) => el("li", {}, el("code", { textContent: t.toolName }), el("span", { className: "num", textContent: `${numberFormat.format(t.calls)} kald` })))
      : [el("li", { className: "muted", textContent: "Ingen tool-kald endnu." })]),
  );
}

function emptyRow(colSpan, text) {
  return el("tr", {}, el("td", { colSpan, className: "empty", textContent: text }));
}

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
  const changed = key !== currentSection;
  currentSection = key;
  for (const name of Object.keys(SECTIONS)) $(`section-${name}`).hidden = name !== key;
  for (const link of document.querySelectorAll(".settings-nav a[data-section]")) {
    if (link.dataset.section === key) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  document.title = `${SECTIONS[key].title} · Indstillinger`;
  if (changed) notify("");
  setNavOpen(false);

  const section = SECTIONS[key];
  const root = $(`section-${key}`);
  if (section.org) {
    const hasOrg = Boolean(contextOrgId);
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

async function loadOrgContextOptions(selectedId) {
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
  contextOrgId = id || null;
  try {
    if (contextOrgId) sessionStorage.setItem(ORG_CONTEXT_KEY, contextOrgId);
    else sessionStorage.removeItem(ORG_CONTEXT_KEY);
  } catch (err) { console.warn("Org-konteksten kunne ikke gemmes:", err); }
  if (isPlatformAdmin()) $("org-context-select").value = contextOrgId || "";
}

// Skifter til en organisation og åbner dens org-side.
function openOrgContext(id) {
  setContextOrg(id);
  if (window.location.hash === "#organization") showSection("organization");
  else window.location.hash = "organization";
}

$("org-context-select").addEventListener("change", (event) => {
  setContextOrg(event.target.value);
  if (SECTIONS[currentSection]?.org) showSection(currentSection);
});

// =====================================================================
// Profil
// =====================================================================

function renderProfileAvatar() {
  renderAvatar($("profile-avatar"), me);
  $("avatar-remove").hidden = !me.avatarUrl;
  initUserMenu(me);
}

async function loadProfile() {
  const f = $("profile-form").elements;
  f.displayName.value = me.displayName || "";
  f.email.value = me.email;
  $("profile-role").textContent = ROLE_NAMES[me.role] || me.role;
  $("profile-org").textContent = me.organization?.name || "";
  $("profile-org-wrap").hidden = !me.organization;
  renderProfileAvatar();
}

$("profile-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const displayName = event.target.elements.displayName.value.trim();
  run(event.submitter, async () => {
    const data = await api("/api/me", { method: "PATCH", body: JSON.stringify({ displayName }) });
    me.displayName = data.displayName;
    renderProfileAvatar();
    notify("Profilen er gemt.", "success");
  });
});

$("avatar-upload").addEventListener("click", () => $("avatar-file").click());
$("avatar-file").addEventListener("change", (event) => {
  const [file] = event.target.files;
  event.target.value = "";
  if (!file || !validImage(file)) return;
  run($("avatar-upload"), async () => {
    const body = new FormData();
    body.append("avatar", file);
    const data = await api("/api/me/avatar", { method: "POST", body });
    me.avatarUrl = data.avatarUrl;
    renderProfileAvatar();
    notify("Profilbilledet er opdateret.", "success");
  });
});

$("avatar-remove").addEventListener("click", (event) => {
  if (!confirm("Fjern dit profilbillede?")) return;
  run(event.currentTarget, async () => {
    await api("/api/me/avatar", { method: "DELETE" });
    me.avatarUrl = null;
    renderProfileAvatar();
    notify("Profilbilledet er fjernet.", "success");
  });
});

// =====================================================================
// Forbindelser
// =====================================================================

// connectUrl får ?return=settings, så OAuth-flowet sender brugeren tilbage hertil.
const CONNECTIONS = [
  { key: "outlook", name: "Microsoft 365", services: "Outlook-mail, kalender, OneDrive, kontakter og opgaver", connectUrl: "/auth/microsoft/connect",
    connected: (c) => Boolean(c.outlook), detail: () => "Microsoft 365" },
  { key: "google", name: "Google Workspace", services: "Gmail, kalender, Drive, kontakter og opgaver", connectUrl: "/auth/google/login",
    connected: (c) => Boolean(c.google?.connected), detail: () => "Google Workspace" },
  { key: "slack", name: "Slack", services: "Kanaler, søgning og beskeder", connectUrl: "/auth/slack/login",
    connected: (c) => Boolean(c.slack?.connected), detail: (c) => c.slack.teamName || "Slack" },
  { key: "economic", name: "e-conomic", services: "Kunder, fakturaer og varer", connectUrl: null,
    connected: (c) => Boolean(c.economic?.connected), detail: (c) => c.economic.companyName || "e-conomic" },
  { key: "dinero", name: "Dinero", services: "Fakturaer, kontakter, produkter og saldobalance", connectUrl: "/auth/dinero/login",
    connected: (c) => Boolean(c.dinero?.connected), detail: (c) => c.dinero.organizationName || "Dinero" },
];

async function refreshMe() {
  me = await api("/api/me");
}

function renderConnections() {
  const c = me.connectors;
  const enabled = me.enabledPersonalConnectors || [];
  if (!c) {
    $("connection-list").replaceChildren(el("p", { className: "empty-state", textContent: "Kunne ikke hente forbindelser. Prøv at genindlæse siden." }));
    return;
  }
  const cards = CONNECTIONS.map((def) => {
    const connected = def.connected(c);
    const isEnabled = enabled.includes(def.key);
    const since = me.connectedAt?.[def.key];
    let stateText = "Ikke forbundet";
    if (connected) stateText = `Forbundet${since ? ` siden ${shortDateFormat.format(new Date(since))}` : ""}`;
    else if (!isEnabled) stateText = "Ikke aktiveret af din organisation";

    const actions = el("div", { className: "button-row" });
    const adminManaged = (me.adminManagedConnectors || []).includes(def.key) && !isPlatformAdmin();
    if (connected && adminManaged) {
      if (isEnabled) actions.append(connectButton(def, "Forbind igen", "secondary small"));
      actions.append(el("small", { className: "muted", textContent: "Afbrydes af administrator" }));
    } else if (connected) {
      if (isEnabled) actions.append(connectButton(def, "Forbind igen", "secondary small"));
      const disconnect = el("button", { type: "button", className: "danger small", textContent: "Afbryd" });
      disconnect.addEventListener("click", () => {
        if (!confirm(`Afbryd forbindelsen til ${def.name}? Dine tokens slettes.`)) return;
        run(disconnect, async () => {
          await api(`/api/connections/${def.key}`, { method: "DELETE" });
          await refreshMe();
          renderConnections();
          notify(`${def.name} er afbrudt.`, "success");
        });
      });
      actions.append(disconnect);
    } else if (isEnabled) {
      actions.append(connectButton(def, "Forbind", "small"));
    }

    return el(
      "div",
      { className: connected ? "connection-card connected" : "connection-card" },
      el("span", { className: "connection-icon" }, connectorIcon(def.key, 24)),
      el(
        "div",
        { className: "connection-info" },
        el("strong", { textContent: def.name }),
        el("small", { textContent: connected ? `${def.detail(c)} · ${def.services}` : def.services }),
        el("span", { className: connected ? "connection-state on" : "connection-state", textContent: stateText }),
      ),
      actions,
    );
  });

  const sql = c.sql || {};
  cards.push(
    el(
      "div",
      { className: sql.personal || sql.shared ? "connection-card connected" : "connection-card" },
      el("span", { className: "connection-icon" }, connectorIcon("sql", 22)),
      el(
        "div",
        { className: "connection-info" },
        el("strong", { textContent: "SQL Server" }),
        el("small", { textContent: "Sættes op af en administrator" }),
        el("span", {
          className: sql.personal || sql.shared ? "connection-state on" : "connection-state",
          textContent: sql.shared ? `${sql.sharedName || "SQL Server"} · Delt af din organisation` : sql.personal ? "Personlig forbindelse" : "Ikke sat op",
        }),
      ),
    ),
  );
  $("connection-list").replaceChildren(...cards);
}

function connectButton(def, label, className) {
  if (def.connectUrl) return el("a", { className: `button ${className}`, href: `${def.connectUrl}?return=settings`, textContent: label });
  const button = el("button", { type: "button", className, textContent: label });
  button.addEventListener("click", openEconomicDialog);
  return button;
}

async function loadConnections() {
  await refreshMe();
  renderConnections();
  loadSyncStatus();
}

// --- Datasynkronisering: seneste automatiske sync pr. regnskabssystem (kun visning; synken startes aldrig herfra) ---

const SYNC_CONNECTOR_NAMES = { dinero: "Dinero", economic: "e-conomic" };
const SYNC_ENTITY_NAMES = { contacts: "kontakter", invoices: "fakturaer", products: "produkter" };
const syncTimeFormat = new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });

// Én række pr. system: seneste kørsel, antal pr. entity og status (fejlet, hvis bare én entity fejlede).
function renderSyncStatus(jobs) {
  const byConnector = new Map();
  for (const job of jobs) byConnector.set(job.connector, [...(byConnector.get(job.connector) || []), job]);
  if (!byConnector.size) {
    $("sync-status").replaceChildren(el("p", { className: "muted", textContent: "Der er ikke synkroniseret data endnu. Forbind Dinero eller e-conomic for at komme i gang." }));
    return;
  }
  const rows = [...byConnector].map(([connector, entityJobs]) => {
    const failed = entityJobs.filter((j) => j.status === "failed");
    const running = entityJobs.some((j) => j.status === "running");
    const latest = entityJobs.map((j) => j.completed_at).filter(Boolean).sort().at(-1);
    const counts = entityJobs.map((j) => `${j.records_synced} ${SYNC_ENTITY_NAMES[j.entity] || j.entity}`).join(", ");
    const state = failed.length ? "failed" : running ? "running" : "completed";
    const stateText = { failed: "Fejlet", running: "Kører", completed: "Gennemført" }[state];
    const name = SYNC_CONNECTOR_NAMES[connector] || connector;
    return el(
      "div",
      { className: "sync-row" },
      CONNECTOR_META[connector] ? el("span", { className: "connection-icon" }, connectorIcon(connector, 20)) : "",
      el(
        "div",
        { className: "sync-info" },
        el("strong", { textContent: name }),
        el("small", { textContent: `${latest ? `Seneste kørsel ${syncTimeFormat.format(new Date(latest))}` : "Ikke gennemført endnu"} · ${counts}` }),
        ...failed.map((j) => el("small", { className: "sync-error", textContent: `${SYNC_ENTITY_NAMES[j.entity] || j.entity}: ${j.error || "Ukendt fejl"}` })),
      ),
      el("span", { className: `sync-state ${state}`, textContent: stateText }),
    );
  });
  $("sync-status").replaceChildren(...rows);
}

async function loadSyncStatus() {
  try {
    renderSyncStatus(await api("/api/sync/status"));
  } catch (err) {
    console.warn("Sync-status kunne ikke hentes:", err);
    $("sync-status").replaceChildren(el("p", { className: "muted", textContent: err.message || "Sync-status kunne ikke hentes." }));
  }
}

// --- e-conomic: OAuth eller manuelle tokens (samme som i chatten) ---

const economicDialog = $("economic-dialog");
const economicForm = $("economic-form");
const economicError = $("economic-error");

function openEconomicDialog() {
  economicForm.reset();
  economicError.hidden = true;
  economicDialog.showModal();
}
$("economic-cancel").addEventListener("click", () => economicDialog.close());

economicForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const appSecretToken = economicForm.elements.appSecretToken.value.trim();
  const agreementGrantToken = economicForm.elements.agreementGrantToken.value.trim();
  if (!appSecretToken || !agreementGrantToken) {
    economicError.textContent = "Udfyld begge tokens.";
    economicError.hidden = false;
    return;
  }
  const save = $("economic-save");
  save.disabled = true;
  save.textContent = "Tester forbindelsen…";
  economicError.hidden = true;
  try {
    const res = await fetch("/api/economic-connection", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ appSecretToken, agreementGrantToken }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) throw new Error(data.error || "Kunne ikke forbinde til e-conomic.");
    economicDialog.close();
    notify(`${data.message || "e-conomic er forbundet"}.`, "success");
    await loadConnections();
  } catch (err) {
    console.warn("e-conomic kunne ikke forbindes:", err);
    economicError.textContent = err.message;
    economicError.hidden = false;
  } finally {
    save.disabled = false;
    save.textContent = "Gem tokens";
  }
});

// Resultat fra OAuth-callbacks: /settings?google=connected#connections
const RESULT_TEXT = {
  connected: (name) => ["success", `${name} er forbundet.`],
  partial: (name) => ["error", `${name} er forbundet, men ikke alle tilladelser blev givet. Forbind igen og sæt flueben ved alle.`],
  cancelled: (name) => ["error", `Forbindelsen til ${name} blev annulleret.`],
  expired: (name) => ["error", `Forbindelsen til ${name} skal startes herfra. Prøv igen.`],
  error: (name) => ["error", `Forbindelsen til ${name} fejlede. Prøv igen.`],
};

function connectionResult() {
  const params = new URLSearchParams(window.location.search);
  let result = null;
  for (const def of CONNECTIONS) {
    const text = RESULT_TEXT[params.get(def.key)];
    if (text) result = text(def.name);
  }
  if (params.toString()) history.replaceState(null, "", `${window.location.pathname}${window.location.hash}`);
  return result;
}

// =====================================================================
// Udseende, abonnement, support
// =====================================================================

async function loadAppearance() {
  for (const radio of document.querySelectorAll('input[name="scheme"]')) radio.checked = radio.value === getColorScheme();
}
for (const radio of document.querySelectorAll('input[name="scheme"]')) {
  radio.addEventListener("change", () => setColorScheme(radio.value));
}
document.addEventListener("colorschemechange", loadAppearance);

async function loadSubscription() {
  const org = me.organization;
  $("plan-name").textContent = org ? PLAN_NAMES[org.plan] || org.plan : isPlatformAdmin() ? "Platform" : "–";
  $("plan-org").textContent = org ? org.name : "";
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), 1);
  const end = new Date(now.getFullYear(), now.getMonth() + 1, 0);
  $("plan-period").textContent = `${shortDateFormat.format(start)} – ${shortDateFormat.format(end)}`;
}
for (const button of document.querySelectorAll("[data-soon]")) {
  button.addEventListener("click", () => notify(`${button.dataset.soon} kommer snart. Skriv til os under Support & feedback, hvis du har brug for det nu.`, "success"));
}

const MAX_FEEDBACK_CHARS = 5000;
const feedbackField = $("feedback-form").elements.message;
function updateFeedbackCount() {
  const length = feedbackField.value.length;
  $("feedback-count").textContent = `${length} / ${MAX_FEEDBACK_CHARS}`;
  $("feedback-count").classList.toggle("over", length > MAX_FEEDBACK_CHARS);
}
feedbackField.addEventListener("input", updateFeedbackCount);
$("feedback-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const message = feedbackField.value.trim();
  if (!message) return notify("Skriv en besked først.");
  run(event.submitter, async () => {
    await api("/api/feedback", { method: "POST", body: JSON.stringify({ message }) });
    event.target.reset();
    updateFeedbackCount();
    notify("Tak for din feedback!", "success");
  });
});

// =====================================================================
// Organisation (kun platform admin, for den valgte org)
// =====================================================================

async function fetchOrg() {
  return api(orgPath());
}

async function loadOrganization() {
  const orgId = contextOrgId;
  const { organization: org, systemPrompt, theme } = await fetchOrg();
  if (orgId !== contextOrgId) return;
  $("org-meta").textContent = `${org.name} · ${org.slug} · ${PLAN_NAMES[org.plan] || org.plan}${org.active ? "" : " · Inaktiv"}`;

  const settings = $("org-settings").elements;
  settings.name.value = org.name;
  settings.plan.value = org.plan;
  settings.active.checked = org.active;

  $("system-prompt").value = systemPrompt || "";
  updatePromptCount();
  fillThemeForm(theme || {});
}

$("org-settings").addEventListener("submit", (event) => {
  event.preventDefault();
  const f = event.target.elements;
  if (!f.active.checked && !confirm("Deaktiver organisationen? Alle dens brugere lukkes ude med det samme.")) return;
  run(event.submitter, async () => {
    await api(orgPath(), { method: "PUT", body: JSON.stringify({ name: f.name.value.trim(), plan: f.plan.value, active: f.active.checked }) });
    await loadOrganization();
    await loadOrgContextOptions(contextOrgId);
    notify("Organisationen er gemt.", "success");
  });
});

const PERSONAL_NAMES = { outlook: "Outlook", slack: "Slack", google: "Google Workspace", economic: "e-conomic", dinero: "Dinero" };
$("personal-connectors").addEventListener("change", (event) => {
  const boxes = [...$("personal-connectors").querySelectorAll("input")];
  const changed = event.target;
  const connectors = boxes.filter((b) => b.checked).map((b) => b.value);
  boxes.forEach((b) => (b.disabled = true));
  api(orgPath("/personal-connectors"), { method: "PUT", body: JSON.stringify({ connectors }) })
    .then((data) => {
      const name = PERSONAL_NAMES[changed.value];
      notify(changed.checked ? `${name} er slået til for organisationen.` : `${name} er slået fra for organisationen.`, "success");
      boxes.forEach((b) => (b.checked = data.connectors.includes(b.value)));
    })
    .catch((err) => {
      changed.checked = !changed.checked;
      notify(err.message);
    })
    .finally(() => boxes.forEach((b) => (b.disabled = false)));
});

const MAX_PROMPT_CHARS = 2000;
function updatePromptCount() {
  const length = $("system-prompt").value.length;
  $("prompt-count").textContent = `${length} / ${MAX_PROMPT_CHARS}`;
  $("prompt-count").classList.toggle("over", length > MAX_PROMPT_CHARS);
}
$("system-prompt").addEventListener("input", updatePromptCount);

$("org-prompt").addEventListener("submit", (event) => {
  event.preventDefault();
  const prompt = $("system-prompt").value;
  if (prompt.length > MAX_PROMPT_CHARS) return notify(`AI-instruktionerne må højst være ${MAX_PROMPT_CHARS} tegn.`);
  run(event.submitter, async () => {
    const data = await api(orgPath("/system-prompt"), { method: "PUT", body: JSON.stringify({ prompt }) });
    $("system-prompt").value = data.prompt;
    updatePromptCount();
    notify(data.prompt ? "AI-instruktionerne er gemt." : "AI-instruktionerne er fjernet.", "success");
  });
});

// --- Tema og logo ---

// Firmaoplysningerne (company*, quote*) bruges på tilbud som PDF, ikke i chatten.
const COMPANY_FIELDS = ["companyAddress", "companyCvr", "companyEmail", "companyPhone", "companyBank", "quoteValidityDays", "quotePaymentTerms"];
const THEME_FORM_FIELDS = ["companyName", "logoUrl", "faviconUrl", "primaryColor", "accentColor", "headerBg", "headerText", "welcomeMessage", "chatPlaceholder", ...COMPANY_FIELDS];

function themeFromForm({ includeEmpty = false } = {}) {
  const f = $("org-theme").elements;
  const out = {};
  for (const name of THEME_FORM_FIELDS) {
    const value = f[name].value.trim();
    if (includeEmpty || value) out[name] = value;
  }
  return out;
}

function fillThemeForm(theme) {
  const f = $("org-theme").elements;
  f.companyName.value = theme.companyName || "";
  f.logoUrl.value = theme.logoUrl || "";
  f.faviconUrl.value = theme.faviconUrl || "";
  f.primaryColor.value = theme.primaryColor || DEFAULT_THEME.primaryColor;
  f.accentColor.value = theme.accentColor || DEFAULT_THEME.accentColor;
  f.headerBg.value = theme.headerBg || DEFAULT_THEME.headerBg;
  f.headerText.value = theme.headerText || DEFAULT_THEME.headerText;
  f.welcomeMessage.value = theme.welcomeMessage || "";
  f.chatPlaceholder.value = theme.chatPlaceholder || "";
  for (const name of COMPANY_FIELDS) f[name].value = theme[name] || "";
  updateThemePreview();
}

function updateThemePreview() {
  const raw = themeFromForm({ includeEmpty: true });
  const theme = { ...DEFAULT_THEME, ...Object.fromEntries(Object.entries(raw).filter(([, value]) => value)) };
  const count = JSON.stringify(themeFromForm()).length;
  $("theme-count").textContent = `${count} / 5000`;
  $("theme-count").classList.toggle("over", count > 5000);

  const head = $("theme-preview-head");
  head.style.background = theme.headerBg;
  head.style.color = theme.headerText;
  $("theme-preview-bubble").style.background = theme.primaryColor;
  $("theme-preview-input").style.borderColor = theme.accentColor;
  $("theme-preview-input").textContent = theme.chatPlaceholder;
  $("theme-preview-bubble").textContent = theme.welcomeMessage;

  const logoUrl = raw.logoUrl.trim();
  $("logo-preview").replaceChildren(logoUrl ? el("img", { src: logoUrl, alt: "Nuværende logo" }) : document.createTextNode("Intet logo"));
  $("logo-remove").hidden = !logoUrl;
  const faviconUrl = raw.faviconUrl.trim();
  const tabIcon = faviconUrl || logoUrl;
  $("favicon-preview").replaceChildren(
    ...(tabIcon ? [el("img", { src: tabIcon, alt: "Nuværende ikon" })] : []),
    document.createTextNode(faviconUrl ? "" : logoUrl ? "Bruger logoet" : "Standardikon"),
  );
  $("favicon-remove").hidden = !faviconUrl;
  head.replaceChildren();
  if (logoUrl) head.append(el("img", { src: logoUrl, alt: "" }));
  head.append(el("span", { textContent: theme.companyName }));
}

$("org-theme").addEventListener("input", updateThemePreview);

function setLogoUrl(url) {
  $("org-theme").elements.logoUrl.value = url || "";
  updateThemePreview();
}

$("logo-upload").addEventListener("click", () => $("logo-file").click());
$("logo-file").addEventListener("change", (event) => {
  const [file] = event.target.files;
  event.target.value = "";
  if (!file || !validImage(file)) return;
  run($("logo-upload"), async () => {
    const body = new FormData();
    body.append("logo", file);
    // Ingen Content-Type-header: browseren sætter multipart-grænsen selv.
    const data = await api(orgPath("/logo"), { method: "POST", body });
    setLogoUrl(data.logoUrl);
    notify("Logoet er uploadet.", "success");
  });
});

$("favicon-upload").addEventListener("click", () => $("favicon-file").click());
$("favicon-file").addEventListener("change", (event) => {
  const [file] = event.target.files;
  event.target.value = "";
  if (!file || !validImage(file)) return;
  run($("favicon-upload"), async () => {
    const body = new FormData();
    body.append("logo", file);
    const data = await api(orgPath("/favicon"), { method: "POST", body });
    $("org-theme").elements.faviconUrl.value = data.faviconUrl || "";
    updateThemePreview();
    notify("Ikonet er uploadet.", "success");
  });
});

$("favicon-remove").addEventListener("click", (event) => {
  if (!confirm("Fjern organisationens ikon? Fanen bruger så logoet.")) return;
  run(event.currentTarget, async () => {
    await api(orgPath("/favicon"), { method: "DELETE" });
    $("org-theme").elements.faviconUrl.value = "";
    updateThemePreview();
    notify("Ikonet er fjernet.", "success");
  });
});

$("logo-remove").addEventListener("click", (event) => {
  if (!confirm("Fjern organisationens logo?")) return;
  run(event.currentTarget, async () => {
    await api(orgPath("/logo"), { method: "DELETE" });
    setLogoUrl("");
    notify("Logoet er fjernet.", "success");
  });
});

$("org-theme").addEventListener("submit", (event) => {
  event.preventDefault();
  const theme = themeFromForm();
  if (JSON.stringify(theme).length > 5000) return notify("Temaet må højst fylde 5000 tegn.");
  run(event.submitter, async () => {
    const data = await api(orgPath("/theme"), { method: "PUT", body: JSON.stringify(theme) });
    fillThemeForm(data.theme || {});
    notify("Temaet er gemt.", "success");
  });
});

// =====================================================================
// Brugere i organisationen
// =====================================================================

async function loadOrgUsers() {
  const orgId = contextOrgId;
  const { users } = await api(`/api/org/users?${orgQuery()}`);
  if (orgId !== contextOrgId) return;
  const admins = users.filter((u) => u.role === "org_admin").length;
  $("org-users-summary").textContent = `${users.length} ${users.length === 1 ? "bruger" : "brugere"}, heraf ${admins} org ${admins === 1 ? "admin" : "admins"}.`;

  // Org admin ser kun brugerne; invitation, roller, (de)aktivering og fjernelse er platform admins.
  const readOnly = !isPlatformAdmin();
  const rows = users.map((user) => {
    const isMe = user.email === me.email;
    const locked = readOnly || isMe || user.role === "platform_admin";
    const role = locked
      ? el("span", { className: user.role === "user" ? "badge" : "badge accent", textContent: ROLE_NAMES[user.role] || user.role })
      : el(
          "select",
          { ariaLabel: `Rolle for ${user.email}` },
          el("option", { value: "user", textContent: ROLE_NAMES.user, selected: user.role === "user" }),
          el("option", { value: "org_admin", textContent: ROLE_NAMES.org_admin, selected: user.role === "org_admin" }),
        );
    if (!locked) {
      role.addEventListener("change", () => {
        const previous = user.role;
        run(role, async () => {
          try {
            await api(`/api/org/users/${encodeURIComponent(user.id)}/role?${orgQuery()}`, { method: "PATCH", body: JSON.stringify({ role: role.value }) });
            notify(`${user.email} er nu ${ROLE_NAMES[role.value]}.`, "success");
            await loadOrgUsers();
          } catch (err) {
            role.value = previous;
            throw err;
          }
        });
      });
    }

    const remove = locked ? null : el("button", { type: "button", className: "danger small", textContent: "Fjern" });
    remove?.addEventListener("click", () => {
      if (!confirm(`Fjern ${user.email} fra organisationen? Brugeren mister adgangen med det samme og skal inviteres igen for at komme tilbage.`)) return;
      run(remove, async () => {
        await api(`/api/org/users/${encodeURIComponent(user.id)}?${orgQuery()}`, { method: "DELETE" });
        notify(`${user.email} er fjernet.`, "success");
        await loadOrgUsers();
      });
    });

    return el(
      "tr",
      {},
      userCell(user),
      el("td", {}, role),
      el("td", {}, statusEl(user.active)),
      lastLoginCell(user),
      el("td", {}, connectorChips(user.connectors, user, loadOrgUsers)),
      el("td", {}, readOnly ? null : el("div", { className: "row-actions" }, toggleActiveButton(user, loadOrgUsers), remove)),
    );
  });
  $("org-users").replaceChildren(...(rows.length ? rows : [emptyRow(6, readOnly ? "Ingen brugere endnu." : "Ingen brugere endnu. Invitér den første ovenfor.")]));
}

$("invite").addEventListener("submit", (event) => {
  event.preventDefault();
  const f = event.target.elements;
  const email = f.email.value.trim();
  if (!email || !f.email.checkValidity()) {
    notify("Skriv en gyldig email.");
    f.email.focus();
    return;
  }
  run(event.submitter, async () => {
    const data = await api(`/api/org/invite?${orgQuery()}`, {
      method: "POST",
      body: JSON.stringify({ email, displayName: f.displayName.value.trim() || undefined, role: f.role.value }),
    });
    event.target.reset();
    await loadOrgUsers();
    const role = ROLE_NAMES[data.user.role] || data.user.role;
    const validity = "Gælder i 24 timer og kan bruges én gang.";
    const existingNote = data.existing ? "Brugeren fandtes allerede – der er lavet et nyt link. " : "";
    if (data.emailSent) {
      notify(`Invitation sendt til ${data.user.email}.`, "success");
      $("invite-for").textContent = `Invite-link til ${data.user.email} (${role}):`;
      $("invite-note").textContent = `${existingNote}Linket er også sendt på email. ${validity}`;
    } else {
      notify("Email-afsendelse er slået fra. Kopiér linket herunder og send det manuelt.");
      $("invite-for").textContent = `Send dette link manuelt til ${data.user.email} (${role}):`;
      $("invite-note").textContent = `${existingNote}${validity}`;
    }
    $("invite-link").value = data.link;
    $("copy-invite").textContent = "Kopiér";
    $("invite-result").hidden = false;
    $("invite-link").select();
  });
});
$("copy-invite").addEventListener("click", (event) => copyToClipboard($("invite-link"), event.currentTarget));

// =====================================================================
// API & integrationer
// =====================================================================

const DEFAULT_MAX_TOKENS = 4096;
function fillAiConfig(config) {
  const f = $("ai-config").elements;
  for (const radio of f.tier) radio.checked = radio.value === config.tier;
  $("ai-key-status").textContent = config.apiKey || "Ikke sat";
  f.apiKey.value = "";
  f.model.value = config.model || "";
  f.maxTokens.value = config.maxTokens || DEFAULT_MAX_TOKENS;
}

async function loadApi() {
  const orgId = contextOrgId;
  $("mcp-url").value = me.mcpUrl || "";
  $("copy-mcp").textContent = "Kopiér";
  const [{ aiConfig }, { connectors, organization }] = await Promise.all([api(orgPath("/ai-config")), fetchOrg()]);
  if (orgId !== contextOrgId) return;
  fillAiConfig(aiConfig);
  renderSharedConnectors(organization.id, connectors);
  for (const box of $("personal-connectors").querySelectorAll("input")) {
    box.checked = (organization.enabledPersonalConnectors || []).includes(box.value);
  }
}

function renderSharedConnectors(orgId, connectors) {
  const items = connectors.map((c) => {
    const remove = isPlatformAdmin() ? el("button", { type: "button", className: "danger small", textContent: "Fjern" }) : null;
    remove?.addEventListener("click", () => {
      if (!confirm(`Fjern ${c.displayName || CONNECTOR_NAMES[c.connectorType]}? Brugerne mister adgangen med det samme.`)) return;
      run(remove, async () => {
        await api(`/api/admin/organizations/${encodeURIComponent(orgId)}/connectors/${encodeURIComponent(c.id)}`, { method: "DELETE" });
        await loadApi();
      });
    });
    return el(
      "div",
      { className: "connector" },
      el("div", {}, el("strong", { textContent: c.displayName || CONNECTOR_NAMES[c.connectorType] || c.connectorType }),
        el("small", { textContent: `${CONNECTOR_NAMES[c.connectorType] || c.connectorType} · ${c.active ? "Aktiv" : "Inaktiv"}` })),
      remove,
    );
  });
  $("shared-connectors").replaceChildren(...(items.length ? items : [el("p", { className: "empty", textContent: "Ingen delte connectors endnu." })]));
}

$("copy-mcp").addEventListener("click", (event) => copyToClipboard($("mcp-url"), event.currentTarget));

async function saveAiConfig(body, message) {
  const data = await api(orgPath("/ai-config"), { method: "PUT", body: JSON.stringify(body) });
  fillAiConfig(data.aiConfig);
  notify(message, "success");
}

$("ai-key-update").addEventListener("click", (event) => {
  const apiKey = $("ai-config").elements.apiKey.value.trim();
  if (!apiKey && !confirm("Fjern organisationens API key? Chatten bruger så platformens key.")) return;
  run(event.currentTarget, () => saveAiConfig({ apiKey }, apiKey ? "API key er opdateret." : "API key er fjernet."));
});

$("ai-config").addEventListener("submit", (event) => {
  event.preventDefault();
  if (!isPlatformAdmin()) return;
  const f = event.target.elements;
  const maxTokens = Number(f.maxTokens.value || DEFAULT_MAX_TOKENS);
  if (!Number.isInteger(maxTokens) || maxTokens < 1024 || maxTokens > 8192) return notify("Max tokens skal være et heltal mellem 1024 og 8192.");
  const body = { tier: f.tier.value || null, model: f.model.value || null, maxTokens };
  // En indtastet key gemmes også med "Gem"; et tomt felt rører ikke den gemte key.
  const apiKey = f.apiKey.value.trim();
  if (apiKey) body.apiKey = apiKey;
  run(event.submitter, () => saveAiConfig(body, "AI-konfigurationen er gemt."));
});

$("connector-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const form = event.target;
  const f = form.elements;
  const missing = ["displayName", "host", "database", "username", "password"].find((name) => !f[name].value.trim());
  if (missing) {
    notify("Udfyld alle felter for SQL Server-forbindelsen.");
    f[missing].focus();
    return;
  }
  run(event.submitter, async () => {
    event.submitter.textContent = "Tester forbindelsen…";
    try {
      await api(orgPath("/connectors"), {
        method: "POST",
        body: JSON.stringify({
          connectorType: "sql_server",
          displayName: f.displayName.value.trim(),
          config: {
            host: f.host.value.trim(),
            port: Number(f.port.value) || 1433,
            database: f.database.value.trim(),
            username: f.username.value.trim(),
            password: f.password.value,
            encrypt: f.encrypt.checked,
          },
        }),
      });
      form.reset();
      await loadApi();
      notify("Forbindelsen virker og er gemt.", "success");
    } finally {
      event.submitter.textContent = "Test og tilføj";
    }
  });
});

// =====================================================================
// Forbrug
// =====================================================================

async function loadUsage() {
  const orgId = contextOrgId;
  const period = $("usage-period").value;
  const [data, { users }] = await Promise.all([
    api(orgPath(`/usage?period=${period}`)),
    api(`/api/org/users?${orgQuery()}`),
  ]);
  if (orgId !== contextOrgId) return;
  renderUsage(data, users);
}

function renderUsage({ summary, usage }, users) {
  $("usage-hint").textContent = "Tal i UTC. Prisen er estimeret ud fra Anthropics listepriser per model.";
  $("usage-stats").replaceChildren(
    stat("Tokens i alt", formatTokens(summary.totalTokens), `${formatTokens(summary.inputTokens)} input · ${formatTokens(summary.outputTokens)} output`),
    stat("Estimeret pris", formatUsd(summary.estimatedCostUsd)),
    stat("AI-kald", numberFormat.format(summary.apiCalls)),
  );
  toolList($("usage-tools"), summary.topTools);

  const days = usage.daily;
  const peak = Math.max(0, ...days.map((d) => d.totalTokens));
  $("usage-bars").replaceChildren(
    ...days.map((d) => {
      const label = `${dayFormat.format(new Date(d.date))}: ${numberFormat.format(d.totalTokens)} tokens, ${numberFormat.format(d.apiCalls)} kald`;
      const height = d.totalTokens ? Math.max(2, (d.totalTokens / peak) * 100) : 0;
      const bar = el("div", { className: "bar", tabIndex: 0 }, el("i", { style: `height: ${height}%` }), el("span", { className: "tip", textContent: label }));
      bar.setAttribute("role", "listitem");
      bar.setAttribute("aria-label", label);
      bar.lastChild.setAttribute("aria-hidden", "true");
      return bar;
    }),
  );
  $("usage-axis").replaceChildren(
    el("span", { textContent: days.length ? dayFormat.format(new Date(days[0].date)) : "" }),
    el("span", { textContent: `Maks ${formatTokens(peak)} tokens/dag` }),
    el("span", { textContent: days.length > 1 ? dayFormat.format(new Date(days.at(-1).date)) : "" }),
  );

  // Forbrug logges på email; brugere uden forbrug vises også, så listen er komplet.
  const byEmail = new Map((usage.users || []).map((u) => [u.userId, u]));
  const names = new Map(users.map((u) => [u.email, u]));
  const emails = [...new Set([...byEmail.keys(), ...users.map((u) => u.email)])];
  emails.sort((a, b) => (byEmail.get(b)?.totalTokens ?? 0) - (byEmail.get(a)?.totalTokens ?? 0) || a.localeCompare(b));
  $("usage-users").replaceChildren(
    ...(emails.length
      ? emails.map((email) => {
          const u = byEmail.get(email);
          const user = names.get(email) || { email, displayName: null };
          return el(
            "tr",
            {},
            userCell(user),
            el("td", { className: "num", textContent: formatTokens(u?.totalTokens ?? 0) }),
            el("td", { className: "num", textContent: numberFormat.format(u?.apiCalls ?? 0) }),
            el("td", { className: "num", textContent: numberFormat.format(u?.toolCalls ?? 0) }),
            el("td", { className: "num", textContent: formatUsd(u?.estimatedCostUsd ?? 0) }),
          );
        })
      : [emptyRow(5, "Intet forbrug i perioden.")]),
  );
}

$("usage-period").addEventListener("change", () => loadUsage().catch((err) => notify(err.message)));

// =====================================================================
// Platform admin: alle organisationer, alle brugere, statistik
// =====================================================================

async function loadOrganizations() {
  const [{ organizations }, usage] = await Promise.all([
    api("/api/admin/organizations"),
    api("/api/admin/usage/summary").then((data) => data.summary).catch((err) => { console.warn("Forbrugsoversigt kunne ikke hentes:", err); return null; }),
  ]);
  const active = organizations.filter((o) => o.active).length;
  const usageByOrg = new Map((usage?.organizations || []).map((u) => [u.orgId, u]));
  $("orgs-summary").textContent = `${organizations.length} ${organizations.length === 1 ? "organisation" : "organisationer"}, ${active} aktive.` +
    (usage ? ` Forbrug denne måned: ${formatTokens(usage.totalTokens)} tokens, ca. ${formatUsd(usage.estimatedCostUsd)}.` : "");
  const rows = organizations.map((org) => {
    const open = el("button", { type: "button", className: "link-button", textContent: org.name, title: "Skift til denne organisation" });
    open.addEventListener("click", () => openOrgContext(org.id));
    return el(
      "tr",
      {},
      el("td", {}, open, el("div", { className: "muted", textContent: org.slug })),
      el("td", {}, el("span", { className: "badge", textContent: PLAN_NAMES[org.plan] || org.plan })),
      el("td", { className: "num", textContent: String(org.userCount ?? 0) }),
      el("td", { className: "num", textContent: String(org.connectorCount ?? 0) }),
      el("td", { className: "num", textContent: usage ? formatTokens(usageByOrg.get(org.id)?.totalTokens ?? 0) : "–" }),
      el("td", { className: "num", textContent: usage ? formatUsd(usageByOrg.get(org.id)?.estimatedCostUsd ?? 0) : "–" }),
      el("td", {}, statusEl(org.active)),
    );
  });
  $("orgs").replaceChildren(...(rows.length ? rows : [emptyRow(7, "Ingen organisationer endnu.")]));
}

// Slug foreslås ud fra navnet, indtil admin selv retter i feltet.
const createOrg = $("create-org");
let slugEdited = false;
createOrg.elements.slug.addEventListener("input", () => (slugEdited = true));
createOrg.elements.name.addEventListener("input", () => {
  if (slugEdited) return;
  createOrg.elements.slug.value = createOrg.elements.name.value
    .toLowerCase()
    .replace(/æ/g, "ae").replace(/ø/g, "oe").replace(/å/g, "aa")
    .normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
    .slice(0, 100);
});

createOrg.addEventListener("submit", (event) => {
  event.preventDefault();
  const f = createOrg.elements;
  if (!f.name.value.trim() || !f.slug.checkValidity() || !f.slug.value) {
    notify("Skriv et navn og en slug med små bogstaver, tal og bindestreger.");
    return;
  }
  run(event.submitter, async () => {
    const { organization } = await api("/api/admin/organizations", {
      method: "POST",
      body: JSON.stringify({ name: f.name.value.trim(), slug: f.slug.value.trim(), plan: f.plan.value }),
    });
    createOrg.reset();
    slugEdited = false;
    await loadOrgContextOptions(organization.id);
    openOrgContext(organization.id);
    notify(`${organization.name} er oprettet. Tilføj delte connectors under API & integrationer og invitér en org admin under Brugere.`, "success");
  });
});

async function loadAllUsers() {
  const { users } = await api("/api/admin/users");
  const active = users.filter((u) => u.active).length;
  $("users-summary").textContent = `${users.length} ${users.length === 1 ? "bruger" : "brugere"}, ${active} aktive.`;
  $("all-users").replaceChildren(
    ...users.map((user) => {
      const isMe = user.email === me.email;
      const role = el(
        "select",
        { disabled: isMe, title: isMe ? "Du kan ikke ændre din egen rolle" : "", ariaLabel: `Rolle for ${user.email}` },
        ...Object.entries(ROLE_NAMES).map(([value, label]) => el("option", { value, textContent: label, selected: value === user.role })),
      );
      role.addEventListener("change", () => {
        const previous = user.role;
        run(role, async () => {
          try {
            await api(`/api/admin/users/${encodeURIComponent(user.id)}/role`, { method: "PUT", body: JSON.stringify({ role: role.value }) });
            notify(`${user.email} er nu ${ROLE_NAMES[role.value]}.`, "success");
            await loadAllUsers();
          } catch (err) {
            role.value = previous;
            throw err;
          }
        });
      });

      let orgCell = el("td", { className: "muted", textContent: "Ingen" });
      if (user.organization) {
        const open = el("button", { type: "button", className: "link-button", textContent: user.organization.name, title: "Skift til denne organisation" });
        open.addEventListener("click", () => openOrgContext(user.organization.id));
        orgCell = el("td", {}, open);
      }

      return el(
        "tr",
        {},
        userCell(user),
        orgCell,
        el("td", {}, role),
        el("td", {}, statusEl(user.active)),
        lastLoginCell(user),
        el("td", {}, connectorChips(user.connectors, user, loadAllUsers)),
        el("td", {}, el("div", { className: "row-actions" }, toggleActiveButton(user, loadAllUsers))),
      );
    }),
  );
}

async function loadPlatformStats() {
  const [stats, summary] = await Promise.all([
    api("/api/admin/platform-stats"),
    api("/api/admin/usage/summary").then((data) => data.summary),
  ]);
  const { usage, users, organizations, conversations } = stats;
  $("platform-month").textContent = `Forbrug for ${usage.month} (UTC). Prisen er estimeret ud fra Anthropics listepriser.`;
  $("platform-stats").replaceChildren(
    stat("Tokens denne måned", formatTokens(usage.totalTokens), `${formatTokens(usage.inputTokens)} input · ${formatTokens(usage.outputTokens)} output`),
    stat("Estimeret pris", formatUsd(usage.estimatedCostUsd), `${numberFormat.format(usage.apiCalls)} AI-kald`),
    stat("Aktive brugere", numberFormat.format(users.activeLast30Days), `logget ind seneste 30 dage · ${numberFormat.format(users.active)} af ${numberFormat.format(users.total)} aktive konti`),
    stat("Organisationer", numberFormat.format(organizations.active), `aktive af ${numberFormat.format(organizations.total)}`),
    stat("Samtaler", numberFormat.format(conversations.total), "i alt"),
  );
  toolList($("platform-tools"), usage.topTools);
  const orgs = summary.organizations || [];
  $("platform-orgs").replaceChildren(
    ...(orgs.length
      ? orgs.map((o) => el(
          "tr",
          {},
          el("td", { textContent: o.name }),
          el("td", { className: "num", textContent: formatTokens(o.totalTokens) }),
          el("td", { className: "num", textContent: numberFormat.format(o.apiCalls) }),
          el("td", { className: "num", textContent: formatUsd(o.estimatedCostUsd) }),
        ))
      : [emptyRow(4, "Intet forbrug denne måned.")]),
  );
}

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

  applyOrgColors(me.theme || {});
  applyOrgFavicon(me.theme || {});
  const companyName = me.theme?.companyName?.trim();
  if (companyName) $("brand-name").textContent = companyName;
  if (me.theme?.logoUrl?.trim()) $("brand-link").prepend(el("img", { src: me.theme.logoUrl.trim(), alt: "" }));
  initUserMenu(me);

  document.querySelector('[data-role="admin"]').hidden = !isAdmin();
  document.querySelector('[data-role="platform"]').hidden = !isPlatformAdmin();
  for (const link of document.querySelectorAll(".settings-nav a[data-section]")) link.hidden = !allowed(link.dataset.section);
  // Kun platform admin redigerer stamdata, AI-konfiguration og delte connectors; API'et tjekker det også.
  for (const node of document.querySelectorAll("[data-platform-only]")) node.hidden = !isPlatformAdmin();
  if (!isPlatformAdmin()) {
    for (const field of $("ai-config").elements) field.disabled = true;
    $("ai-config-hint").textContent = "Administreres af platformen. Kontakt os for at ændre model eller API key.";
    $("shared-hint").textContent = "Delte forbindelser administreres af platformen. Kontakt os for ændringer.";
  }

  if (isPlatformAdmin()) {
    $("org-context").hidden = false;
    let saved = null;
    try { saved = sessionStorage.getItem(ORG_CONTEXT_KEY); } catch (err) { console.warn("Gemt org-kontekst kunne ikke læses:", err); }
    try {
      setContextOrg(await loadOrgContextOptions(saved || me.organization?.id));
    } catch (err) {
      console.warn("Org-konteksten kunne ikke skiftes:", err);
      notify(err.message);
    }
  } else if (me.role === "org_admin") {
    contextOrgId = me.organization?.id || null;
    for (const node of document.querySelectorAll("[data-needs-org]")) node.textContent = "Din bruger er ikke tilknyttet en organisation.";
  }

  const result = connectionResult();
  showSection(sectionFromHash());
  if (result) notify(result[1], result[0]);
})();

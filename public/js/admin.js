const $ = (id) => document.getElementById(id);
const ROLE_NAMES = { platform_admin: "Platform admin", org_admin: "Org admin", user: "Bruger" };
const PLAN_NAMES = { trial: "Trial", starter: "Starter", professional: "Professional", enterprise: "Enterprise" };
const CONNECTOR_NAMES = { sql_server: "SQL Server", outlook_shared: "Delt Outlook", slack_shared: "Delt Slack", custom_api: "Custom API" };
const DEFAULT_THEME = {
  companyName: "G&A Consulting",
  logoUrl: "",
  primaryColor: "#0d9488",
  accentColor: "#14b8a6",
  headerBg: "#ffffff",
  headerText: "#111827",
  welcomeMessage: "Hej! Jeg er G&A Consulting's AI-assistent. Hvad kan jeg hjælpe med?",
  chatPlaceholder: "Spørg mig om noget...",
};
const dateFormat = new Intl.DateTimeFormat("da-DK", { dateStyle: "medium", timeStyle: "short" });

let me = null;
let currentOrgId = null;
const isPlatformAdmin = () => me?.role === "platform_admin";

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
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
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
    notify(err.message);
  } finally {
    if (button && button.isConnected) button.disabled = false;
  }
}

function show(view) {
  for (const id of ["view-orgs", "view-org", "view-users"]) $(id).hidden = id !== view;
  $("tab-orgs").setAttribute("aria-selected", String(view !== "view-users"));
  $("tab-users").setAttribute("aria-selected", String(view === "view-users"));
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

function connectorChips(c) {
  const chip = (label, on, title) => el("span", { className: on ? "chip on" : "chip", textContent: label, title });
  const sql = c?.sql || {};
  return el(
    "div",
    { className: "connectors" },
    chip("Outlook", c?.outlook, c?.outlook ? "Forbundet" : "Ikke forbundet"),
    chip("Slack", c?.slack?.connected, c?.slack?.connected ? `Forbundet: ${c.slack.teamName || "workspace"}` : "Ikke forbundet"),
    chip("Google", c?.google?.connected, c?.google?.connected ? "Forbundet" : "Ikke forbundet"),
    chip("GitHub", c?.github?.connected, c?.github?.connected ? `Forbundet: ${c.github.username || "GitHub"}` : "Ikke forbundet"),
    chip("e-conomic", c?.economic?.connected, c?.economic?.connected ? `Forbundet: ${c.economic.companyName || "e-conomic"}` : "Ikke forbundet"),
    chip(sql.shared ? "SQL · delt" : "SQL", sql.shared || sql.personal, sql.shared ? `Delt: ${sql.sharedName || "SQL Server"}` : sql.personal ? "Personlig forbindelse" : "Ingen"),
  );
}

function toggleButton(user, onDone) {
  const isMe = user.id === me.id || user.email === me.email;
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

function emailCell(user) {
  const isMe = user.email === me.email;
  return el("td", {}, el("strong", { textContent: user.email }), isMe ? el("span", { className: "muted", textContent: " (dig)" }) : null);
}

// --- Organisationer (platform admin) ---

async function loadOrganizations() {
  const [{ organizations }, usage] = await Promise.all([
    api("/api/admin/organizations"),
    api("/api/admin/usage/summary").then((data) => data.summary).catch(() => null),
  ]);
  const active = organizations.filter((o) => o.active).length;
  const usageByOrg = new Map((usage?.organizations || []).map((u) => [u.orgId, u]));
  $("orgs-summary").textContent = `${organizations.length} ${organizations.length === 1 ? "organisation" : "organisationer"}, ${active} aktive.` +
    (usage ? ` Forbrug denne måned: ${formatTokens(usage.totalTokens)} tokens, ca. ${formatUsd(usage.estimatedCostUsd)}.` : "");
  const rows = organizations.map((org) => {
    const open = el("button", { type: "button", className: "link-button", textContent: org.name });
    open.addEventListener("click", () => openOrg(org.id));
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
  $("orgs").replaceChildren(
    ...(rows.length ? rows : [el("tr", {}, el("td", { colSpan: 7, className: "empty", textContent: "Ingen organisationer endnu." }))]),
  );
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
    notify("");
    await openOrg(organization.id);
  });
});

// --- Én organisation ---

async function openOrg(id) {
  const data = await api(`/api/admin/organizations/${encodeURIComponent(id)}`).catch((err) => {
    notify(err.message);
    return null;
  });
  if (!data) return;
  currentOrgId = id;
  notify("");
  $("invite-result").hidden = true;
  renderOrg(data);
  show("view-org");
  loadAiConfig(id).catch((err) => notify(err.message));
  loadUsage(id).catch((err) => { $("usage-hint").textContent = `Kunne ikke hente forbrug: ${err.message}`; });
  window.scrollTo({ top: 0 });
}

function renderOrg({ organization: org, users, connectors, systemPrompt, theme }) {
  $("system-prompt").value = systemPrompt || "";
  updatePromptCount();
  fillThemeForm(theme || {});

  $("org-name").textContent = org.name;
  $("org-meta").textContent = `${org.slug} · ${PLAN_NAMES[org.plan] || org.plan}`;
  $("org-status").replaceChildren(statusEl(org.active));

  for (const box of $("personal-connectors").querySelectorAll("input")) {
    box.checked = (org.enabledPersonalConnectors || []).includes(box.value);
  }

  const settings = $("org-settings").elements;
  settings.name.value = org.name;
  settings.plan.value = org.plan;
  settings.active.checked = org.active;

  const admins = users.filter((u) => u.role === "org_admin").length;
  $("org-users-summary").textContent = `${users.length} ${users.length === 1 ? "bruger" : "brugere"}, heraf ${admins} org ${admins === 1 ? "admin" : "admins"}.`;
  const rows = users.map((user) =>
    el(
      "tr",
      {},
      emailCell(user),
      el("td", { textContent: user.displayName || "–", className: user.displayName ? "" : "muted" }),
      el("td", {}, el("span", { className: user.role === "user" ? "badge" : "badge accent", textContent: ROLE_NAMES[user.role] || user.role })),
      el("td", {}, statusEl(user.active)),
      lastLoginCell(user),
      el("td", {}, connectorChips(user.connectors)),
      el("td", {}, toggleButton(user, () => openOrg(currentOrgId))),
    ),
  );
  $("org-users").replaceChildren(
    ...(rows.length ? rows : [el("tr", {}, el("td", { colSpan: 7, className: "empty", textContent: "Ingen brugere endnu. Inviter den første nedenfor." }))]),
  );

  const items = connectors.map((c) => {
    const remove = isPlatformAdmin() ? el("button", { type: "button", className: "danger small", textContent: "Fjern" }) : null;
    remove?.addEventListener("click", () => {
      if (!confirm(`Fjern ${c.displayName || CONNECTOR_NAMES[c.connectorType]}? Brugerne mister adgangen med det samme.`)) return;
      run(remove, async () => {
        await api(`/api/admin/organizations/${encodeURIComponent(org.id)}/connectors/${encodeURIComponent(c.id)}`, { method: "DELETE" });
        await openOrg(org.id);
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
  $("connectors").replaceChildren(...(items.length ? items : [el("p", { className: "empty", textContent: "Ingen delte connectors endnu." })]));
}

const PERSONAL_NAMES = { outlook: "Outlook", slack: "Slack", google: "Google Workspace", github: "GitHub", economic: "e-conomic" };
$("personal-connectors").addEventListener("change", (event) => {
  const boxes = [...$("personal-connectors").querySelectorAll("input")];
  const changed = event.target;
  const connectors = boxes.filter((b) => b.checked).map((b) => b.value);
  boxes.forEach((b) => (b.disabled = true));
  api(`/api/admin/organizations/${encodeURIComponent(currentOrgId)}/personal-connectors`, {
    method: "PUT",
    body: JSON.stringify({ connectors }),
  })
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

function themeFromForm({ includeEmpty = false } = {}) {
  const f = $("org-theme").elements;
  const out = {};
  for (const name of ["companyName", "logoUrl", "primaryColor", "accentColor", "headerBg", "headerText", "welcomeMessage", "chatPlaceholder"]) {
    const value = f[name].value.trim();
    if (includeEmpty || value) out[name] = value;
  }
  return out;
}

function fillThemeForm(theme) {
  const f = $("org-theme").elements;
  f.companyName.value = theme.companyName || "";
  f.logoUrl.value = theme.logoUrl || "";
  f.primaryColor.value = theme.primaryColor || DEFAULT_THEME.primaryColor;
  f.accentColor.value = theme.accentColor || DEFAULT_THEME.accentColor;
  f.headerBg.value = theme.headerBg || DEFAULT_THEME.headerBg;
  f.headerText.value = theme.headerText || DEFAULT_THEME.headerText;
  f.welcomeMessage.value = theme.welcomeMessage || "";
  f.chatPlaceholder.value = theme.chatPlaceholder || "";
  updateThemePreview();
}

function updateThemePreview() {
  const raw = themeFromForm({ includeEmpty: true });
  const theme = { ...DEFAULT_THEME, ...Object.fromEntries(Object.entries(raw).filter(([, value]) => value)) };
  const count = JSON.stringify(themeFromForm()).length;
  $("theme-count").textContent = `${count} / 5000`;
  $("theme-count").classList.toggle("over", count > 5000);

  $("theme-preview-head").style.background = theme.headerBg;
  $("theme-preview-head").style.color = theme.headerText;
  $("theme-preview-bubble").style.background = theme.primaryColor;
  $("theme-preview-input").style.borderColor = theme.accentColor;
  $("theme-preview-input").textContent = theme.chatPlaceholder;
  $("theme-preview-bubble").textContent = theme.welcomeMessage;

  const logoUrl = raw.logoUrl.trim();
  const logoPreview = $("logo-preview");
  logoPreview.replaceChildren(logoUrl ? Object.assign(document.createElement("img"), { src: logoUrl, alt: "Nuværende logo" }) : document.createTextNode("Intet logo"));
  $("logo-remove").hidden = !logoUrl;
  const head = $("theme-preview-head");
  head.replaceChildren();
  if (logoUrl) head.append(Object.assign(document.createElement("img"), { src: logoUrl, alt: "" }));
  head.append(el("span", { id: "theme-preview-name", textContent: theme.companyName }));
}

$("org-theme").addEventListener("input", updateThemePreview);

// Logoet uploades direkte til Supabase Storage via serveren og gemmes i temaet med det samme.
const LOGO_TYPES = ["image/png", "image/jpeg", "image/svg+xml", "image/webp"];
function setLogoUrl(url) {
  $("org-theme").elements.logoUrl.value = url || "";
  updateThemePreview();
}

$("logo-upload").addEventListener("click", () => $("logo-file").click());
$("logo-file").addEventListener("change", (event) => {
  const [file] = event.target.files;
  event.target.value = "";
  if (!file) return;
  if (!LOGO_TYPES.includes(file.type)) return notify("Logoet skal være et PNG-, JPG-, SVG- eller WebP-billede.");
  if (file.size > 2 * 1024 * 1024) return notify("Logoet er for stort (max 2 MB).");
  run($("logo-upload"), async () => {
    const body = new FormData();
    body.append("logo", file);
    // Ingen Content-Type-header: browseren sætter multipart-grænsen selv.
    const res = await fetch(`/api/admin/organizations/${encodeURIComponent(currentOrgId)}/logo`, { method: "POST", body });
    if (res.status === 401) return void (window.location.href = "/login");
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Upload fejlede (${res.status}).`);
    setLogoUrl(data.logoUrl);
    notify("Logoet er uploadet.", "success");
  });
});

$("logo-remove").addEventListener("click", (event) => {
  if (!confirm("Fjern organisationens logo?")) return;
  run(event.currentTarget, async () => {
    await api(`/api/admin/organizations/${encodeURIComponent(currentOrgId)}/logo`, { method: "DELETE" });
    setLogoUrl("");
    notify("Logoet er fjernet.", "success");
  });
});

$("org-theme").addEventListener("submit", (event) => {
  event.preventDefault();
  const theme = themeFromForm();
  if (JSON.stringify(theme).length > 5000) return notify("Temaet må højst fylde 5000 tegn.");
  run(event.submitter, async () => {
    const data = await api(`/api/admin/organizations/${encodeURIComponent(currentOrgId)}/theme`, {
      method: "PUT",
      body: JSON.stringify(theme),
    });
    fillThemeForm(data.theme || {});
    notify("Temaet er gemt.", "success");
  });
});

// --- Forbrug ---

const numberFormat = new Intl.NumberFormat("da-DK");
const compactFormat = new Intl.NumberFormat("da-DK", { notation: "compact", maximumFractionDigits: 1 });
const usdFormat = new Intl.NumberFormat("da-DK", { style: "currency", currency: "USD", minimumFractionDigits: 2 });
const dayFormat = new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short", timeZone: "UTC" });
const formatTokens = (n) => (n >= 10000 ? compactFormat.format(n) : numberFormat.format(n));
const formatUsd = (n) => usdFormat.format(n);

function stat(label, value, note) {
  return el("div", { className: "stat" }, el("small", { textContent: label }), el("strong", { textContent: value }), note ? el("span", { textContent: note }) : null);
}

function renderUsage({ summary, usage }) {
  $("usage-hint").textContent = "Denne måned (UTC). Prisen er estimeret ud fra Anthropics listepriser per model.";
  $("usage-stats").replaceChildren(
    stat("Tokens i alt", formatTokens(summary.totalTokens), `${formatTokens(summary.inputTokens)} input · ${formatTokens(summary.outputTokens)} output`),
    stat("Estimeret pris", formatUsd(summary.estimatedCostUsd)),
    stat("AI-kald", numberFormat.format(summary.apiCalls)),
  );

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

  $("usage-tools").replaceChildren(
    ...(summary.topTools.length
      ? summary.topTools.map((t) => el("li", {}, el("code", { textContent: t.toolName }), el("span", { className: "num", textContent: `${numberFormat.format(t.calls)} kald` })))
      : [el("li", { className: "muted", textContent: "Ingen tool-kald endnu." })]),
  );
}

async function loadUsage(orgId) {
  const period = $("usage-period").value;
  const data = await api(`/api/admin/organizations/${encodeURIComponent(orgId)}/usage?period=${period}`);
  if (orgId === currentOrgId) renderUsage(data);
}

$("usage-period").addEventListener("change", () => loadUsage(currentOrgId).catch((err) => notify(err.message)));

// --- AI-konfiguration (kun platform admin) ---

const DEFAULT_MAX_TOKENS = 4096;
function fillAiConfig(config) {
  const f = $("ai-config").elements;
  for (const radio of f.tier) radio.checked = radio.value === config.tier;
  $("ai-key-status").textContent = config.apiKey || "Ikke sat";
  f.apiKey.value = "";
  f.model.value = config.model || "";
  f.maxTokens.value = config.maxTokens || DEFAULT_MAX_TOKENS;
}

async function loadAiConfig(orgId) {
  $("ai-config-card").hidden = true;
  if (!isPlatformAdmin()) return;
  const data = await api(`/api/admin/organizations/${encodeURIComponent(orgId)}/ai-config`);
  if (orgId !== currentOrgId) return;
  fillAiConfig(data.aiConfig);
  $("ai-config-card").hidden = false;
}

async function saveAiConfig(body, message) {
  const data = await api(`/api/admin/organizations/${encodeURIComponent(currentOrgId)}/ai-config`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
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
  const f = event.target.elements;
  const maxTokens = Number(f.maxTokens.value || DEFAULT_MAX_TOKENS);
  if (!Number.isInteger(maxTokens) || maxTokens < 1024 || maxTokens > 8192) return notify("Max tokens skal være et heltal mellem 1024 og 8192.");
  const body = { tier: f.tier.value || null, model: f.model.value || null, maxTokens };
  // En indtastet key gemmes også med "Gem"; et tomt felt rører ikke den gemte key.
  const apiKey = f.apiKey.value.trim();
  if (apiKey) body.apiKey = apiKey;
  run(event.submitter, () => saveAiConfig(body, "AI-konfigurationen er gemt."));
});

$("org-prompt").addEventListener("submit", (event) => {
  event.preventDefault();
  const prompt = $("system-prompt").value;
  if (prompt.length > MAX_PROMPT_CHARS) return notify(`AI-instruktionerne må højst være ${MAX_PROMPT_CHARS} tegn.`);
  run(event.submitter, async () => {
    const data = await api(`/api/admin/organizations/${encodeURIComponent(currentOrgId)}/system-prompt`, {
      method: "PUT",
      body: JSON.stringify({ prompt }),
    });
    $("system-prompt").value = data.prompt;
    updatePromptCount();
    notify(data.prompt ? "AI-instruktionerne er gemt." : "AI-instruktionerne er fjernet.", "success");
  });
});

$("org-settings").addEventListener("submit", (event) => {
  event.preventDefault();
  const f = event.target.elements;
  if (!f.active.checked && !confirm("Deaktiver organisationen? Alle dens brugere lukkes ude med det samme.")) return;
  run(event.submitter, async () => {
    await api(`/api/admin/organizations/${encodeURIComponent(currentOrgId)}`, {
      method: "PUT",
      body: JSON.stringify({ name: f.name.value.trim(), plan: f.plan.value, active: f.active.checked }),
    });
    await openOrg(currentOrgId);
    notify("Organisationen er gemt.", "success");
  });
});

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
    const data = await api(`/api/admin/organizations/${encodeURIComponent(currentOrgId)}/invite`, {
      method: "POST",
      body: JSON.stringify({ email, displayName: f.displayName.value.trim() || undefined, role: f.role.value }),
    });
    event.target.reset();
    await openOrg(currentOrgId);
    const role = ROLE_NAMES[data.user.role] || data.user.role;
    const validity = "Gælder i 24 timer og kan bruges én gang.";
    const existingNote = data.existing ? "Brugeren fandtes allerede – der er lavet et nyt link. " : "";
    if (data.emailSent) {
      notify(`Invitation sendt til ${data.user.email}.`, "success");
      $("invite-for").textContent = `Invite-link til ${data.user.email} (${role}):`;
      $("invite-note").textContent = `${existingNote}Linket er også sendt på email. ${validity}`;
    } else {
      notify(`Email-afsendelse er slået fra. Kopiér linket herunder og send det manuelt.`);
      $("invite-for").textContent = `Send dette link manuelt til ${data.user.email} (${role}):`;
      $("invite-note").textContent = `${existingNote}${validity}`;
    }
    $("invite-link").value = data.link;
    $("copy").textContent = "Kopiér";
    $("invite-result").hidden = false;
    $("invite-link").select();
  });
});

$("copy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($("invite-link").value);
  } catch {
    $("invite-link").select();
    document.execCommand("copy");
  }
  $("copy").textContent = "Kopieret ✓";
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
      await api(`/api/admin/organizations/${encodeURIComponent(currentOrgId)}/connectors`, {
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
      await openOrg(currentOrgId);
      notify("Forbindelsen virker og er gemt.", "success");
    } finally {
      event.submitter.textContent = "Test og tilføj";
    }
  });
});

$("back").addEventListener("click", () => {
  notify("");
  show("view-orgs");
  loadOrganizations().catch((err) => notify(err.message));
});

// --- Alle brugere (platform admin) ---

async function loadAllUsers() {
  const { users } = await api("/api/admin/users");
  const active = users.filter((u) => u.active).length;
  $("users-summary").textContent = `${users.length} ${users.length === 1 ? "bruger" : "brugere"}, ${active} aktive.`;
  $("all-users").replaceChildren(
    ...users.map((user) => {
      const isMe = user.email === me.email;
      const role = el(
        "select",
        { className: "small", disabled: isMe, title: isMe ? "Du kan ikke ændre din egen rolle" : "", ariaLabel: `Rolle for ${user.email}` },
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

      const orgCell = user.organization
        ? el("td", {}, (() => {
            const open = el("button", { type: "button", className: "link-button", textContent: user.organization.name });
            open.addEventListener("click", () => openOrg(user.organization.id));
            return open;
          })())
        : el("td", { className: "muted", textContent: "Ingen" });

      return el(
        "tr",
        {},
        emailCell(user),
        el("td", { textContent: user.displayName || "–", className: user.displayName ? "" : "muted" }),
        orgCell,
        el("td", {}, role),
        el("td", {}, statusEl(user.active)),
        lastLoginCell(user),
        el("td", {}, connectorChips(user.connectors)),
        el("td", {}, toggleButton(user, loadAllUsers)),
      );
    }),
  );
}

$("tab-orgs").addEventListener("click", () => {
  notify("");
  show("view-orgs");
  loadOrganizations().catch((err) => notify(err.message));
});
$("tab-users").addEventListener("click", () => {
  notify("");
  show("view-users");
  loadAllUsers().catch((err) => notify(err.message));
});

// --- Start: visning efter rolle ---

api("/api/me")
  .then(async (data) => {
    me = data;
    // /api/me giver ikke id; emailen er unik og bruges til "dig"-markering.
    if (isPlatformAdmin()) {
      $("tabs").hidden = false;
      show("view-orgs");
      await loadOrganizations();
      return;
    }

    // Org admin: kun egen organisation, ingen redigering af org eller credentials.
    $("area-title").textContent = "Brugere";
    document.title = "Brugere · Gustav Consulting";
    $("back").hidden = true;
    $("org-settings-card").hidden = true;
    $("connector-form").hidden = true;
    $("connectors-hint").textContent = "Delte forbindelser administreres af Gustav Consulting. Kontakt os for ændringer.";
    if (!me.organization) {
      notify("Din bruger er ikke tilknyttet en organisation.");
      return;
    }
    await openOrg(me.organization.id);
  })
  .catch((err) => notify(err.message));

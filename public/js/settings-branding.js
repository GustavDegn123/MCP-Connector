// Organisationen (kun platform admin): stamdata, personlige connectors, AI-instruktioner, tema og logo, samt API & integrationer.

import { loadOrgContextOptions } from "./settings-main.js";
import { $, api, CONNECTOR_NAMES, copyToClipboard, DEFAULT_THEME, el, isPlatformAdmin, notify, orgPath, PLAN_NAMES, run, state, validImage } from "./settings-common.js";
// =====================================================================
// Organisation (kun platform admin, for den valgte org)
// =====================================================================

async function fetchOrg() {
  return api(orgPath());
}

export async function loadOrganization() {
  const orgId = state.contextOrgId;
  const { organization: org, systemPrompt, theme } = await fetchOrg();
  if (orgId !== state.contextOrgId) return;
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
    await loadOrgContextOptions(state.contextOrgId);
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

export async function loadApi() {
  const orgId = state.contextOrgId;
  $("mcp-url").value = state.me.mcpUrl || "";
  $("copy-mcp").textContent = "Kopiér";
  const [{ aiConfig }, { connectors, organization }] = await Promise.all([api(orgPath("/ai-config")), fetchOrg()]);
  if (orgId !== state.contextOrgId) return;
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

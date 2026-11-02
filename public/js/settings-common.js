// Indstillingernes fælles grundlag: konstanter, den indloggede bruger og org-konteksten (state) og DOM-hjælpere.
// Et blad-modul uden egne imports, så det altid er evalueret, før sektionsmodulerne bruger det.

export const state = {
  me: null,
  // Organisationen som org-sektionerne arbejder på: org admins egen, platform admins valgte.
  contextOrgId: null,
  currentSection: null,
};


export const $ = (id) => document.getElementById(id);
export const ROLE_NAMES = { platform_admin: "Platform admin", org_admin: "Org admin", user: "Bruger" };
export const PLAN_NAMES = { trial: "Trial", starter: "Starter", professional: "Professional", enterprise: "Enterprise" };
export const CONNECTOR_NAMES = { sql_server: "SQL Server", outlook_shared: "Delt Outlook", slack_shared: "Delt Slack", custom_api: "Custom API" };
export const DEFAULT_THEME = {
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
export const shortDateFormat = new Intl.DateTimeFormat("da-DK", { dateStyle: "medium" });
export const isPlatformAdmin = () => state.me?.role === "platform_admin";
export const isAdmin = () => state.me?.role === "platform_admin" || state.me?.role === "org_admin";

// --- Hjælpere (alt indhold sættes som tekst, aldrig som HTML) ---

export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  Object.assign(node, props);
  node.append(...children.filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

export function notify(text, kind = "error") {
  const notice = $("notice");
  notice.className = kind === "success" ? "notice success" : "notice";
  notice.textContent = text || "";
  notice.hidden = !text;
  if (text) notice.scrollIntoView({ block: "nearest" });
}

export async function api(path, options = {}) {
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
export async function run(button, action) {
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

export const orgQuery = () => `orgId=${encodeURIComponent(state.contextOrgId)}`;
export const orgPath = (suffix = "") => `/api/admin/organizations/${encodeURIComponent(state.contextOrgId)}${suffix}`;

export async function copyToClipboard(input, button) {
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

export function validImage(file) {
  if (!IMAGE_TYPES.includes(file.type)) return notify("Billedet skal være PNG, JPG, SVG eller WebP."), false;
  if (file.size > MAX_IMAGE_BYTES) return notify("Billedet er for stort (max 2 MB)."), false;
  return true;
}

export function statusEl(active, on = "Aktiv", off = "Inaktiv") {
  return el("span", { className: active ? "status on" : "status", textContent: active ? on : off });
}

export function lastLoginCell(user) {
  return el("td", {
    textContent: user.lastLoginAt ? dateFormat.format(new Date(user.lastLoginAt)) : "Aldrig",
    className: user.lastLoginAt ? "" : "muted",
  });
}

export function userCell(user) {
  const isMe = user.email === state.me.email;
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
export function connectorChips(c, user, onChange) {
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

export function toggleActiveButton(user, onDone) {
  const isMe = user.email === state.me.email;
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

export const numberFormat = new Intl.NumberFormat("da-DK");
const compactFormat = new Intl.NumberFormat("da-DK", { notation: "compact", maximumFractionDigits: 1 });
const usdFormat = new Intl.NumberFormat("da-DK", { style: "currency", currency: "USD", minimumFractionDigits: 2 });
export const dayFormat = new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short", timeZone: "UTC" });
export const formatTokens = (n) => (n >= 10000 ? compactFormat.format(n) : numberFormat.format(n));
export const formatUsd = (n) => usdFormat.format(n);

export function stat(label, value, note) {
  return el("div", { className: "stat" }, el("small", { textContent: label }), el("strong", { textContent: value }), note ? el("span", { textContent: note }) : null);
}

export function toolList(target, tools) {
  target.replaceChildren(
    ...(tools.length
      ? tools.map((t) => el("li", {}, el("code", { textContent: t.toolName }), el("span", { className: "num", textContent: `${numberFormat.format(t.calls)} kald` })))
      : [el("li", { className: "muted", textContent: "Ingen tool-kald endnu." })]),
  );
}

export function emptyRow(colSpan, text) {
  return el("tr", {}, el("td", { colSpan, className: "empty", textContent: text }));
}

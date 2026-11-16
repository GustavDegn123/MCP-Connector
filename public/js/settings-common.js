// Indstillingernes fælles grundlag: konstanter, den indloggede bruger og org-konteksten (state) og DOM-hjælpere.
// Et blad-modul uden egne imports, så det altid er evalueret, før sektionsmodulerne bruger det.

export const state = {
  me: null,
  // Organisationen som org-sektionerne arbejder på: org admins egen, platform admins valgte.
  contextOrgId: null,
  currentSection: null,
};


export const $ = (id) => document.getElementById(id);
export const ROLE_NAMES = { platform_admin: "Platformadministrator", org_admin: "Administrator", user: "Bruger" };
export const PLAN_NAMES = { trial: "Trial", starter: "Starter", professional: "Professional", enterprise: "Enterprise" };
export const CONNECTOR_NAMES = { sql_server: "SQL Server", outlook_shared: "Delt Outlook", slack_shared: "Delt Slack", custom_api: "Brugerdefineret API" };
export const DEFAULT_THEME = {
  companyName: "ABSALO",
  logoUrl: "",
  primaryColor: "#6b9e8a",
  accentColor: "#6b9e8a",
  headerBg: "#ffffff",
  headerText: "#111827",
  welcomeMessage: "Jeg har adgang til dine projekter, økonomi, mails og dokumenter",
  chatPlaceholder: "Skriv en besked eller spørg om noget...",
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
  const chips = [
    ["outlook", "Outlook", c?.outlook, c?.outlook ? "Forbundet" : "Ikke forbundet"],
    ["slack", "Slack", c?.slack?.connected, c?.slack?.connected ? `Forbundet: ${c.slack.teamName || "workspace"}` : "Ikke forbundet"],
    ["google", "Google", c?.google?.connected, c?.google?.connected ? "Forbundet" : "Ikke forbundet"],
    ["economic", "e-conomic", c?.economic?.connected, c?.economic?.connected ? `Forbundet: ${c.economic.companyName || "e-conomic"}` : "Ikke forbundet"],
    ["dinero", "Dinero", c?.dinero?.connected, c?.dinero?.connected ? `Forbundet: ${c.dinero.organizationName || "Dinero"}` : "Ikke forbundet"],
    ["eregnskab", "e-Regnskab", c?.eregnskab?.connected, c?.eregnskab?.connected ? `Forbundet: ${c.eregnskab.companyName || "e-Regnskab"}${c.eregnskab.demo ? " (demo)" : ""}` : "Ikke forbundet"],
    ["ordrestyring", "Ordrestyring.dk", c?.ordrestyring?.connected, c?.ordrestyring?.connected ? `Forbundet: ${c.ordrestyring.companyName || "Ordrestyring.dk"}${c.ordrestyring.demo ? " (demo)" : ""}` : "Ikke forbundet"],
    ["minuba", "Minuba", c?.minuba?.connected, c?.minuba?.connected ? `Forbundet: ${c.minuba.companyName || "Minuba"}${c.minuba.demo ? " (demo)" : ""}` : "Ikke forbundet"],
  ];
  // Kun systemer, brugerens organisation har slået til (uden organisation: alle). En forbindelse, der stadig findes til et
  // system, orgen siden har slået fra, vises også, så platform admin kan afbryde den (×).
  const enabled = user?.organization ? user.organization.enabledPersonalConnectors || [] : null;
  const visible = chips.filter(([key, , on]) => !enabled || enabled.includes(key) || on);
  return el("div", { className: "connectors" }, ...visible.map((args) => chip(...args)));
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

// Ikoner til tomme tilstande (indstillingerne har ingen ikon-bibliotek); stierne er fra Lucide.
const EMPTY_ICONS = {
  users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
  building: '<path d="M6 22V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v18Z"/><path d="M6 12H4a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h2M18 9h2a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-2M10 6h4M10 10h4M10 14h4M10 18h4"/>',
  chart: '<path d="M3 3v18h18"/><path d="M18 17V9M13 17V5M8 17v-3"/>',
  sync: '<path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/>',
  plug: '<path d="M12 22v-5M9 8V2M15 8V2M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/>',
  alert: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4M12 17h.01"/>',
};

// Tom tilstand med ikon, overskrift, forklaring og evt. en handling: { icon, title, text, action: { label, onClick } }.
export function emptyState({ icon = "chart", title, text, action, compact = true }) {
  const tile = el("span", { className: "ui-empty-icon" });
  tile.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${EMPTY_ICONS[icon] || EMPTY_ICONS.chart}</svg>`;
  const button = action ? el("button", { type: "button", className: "secondary small ui-empty-action", textContent: action.label }) : null;
  button?.addEventListener("click", action.onClick);
  return el(
    "div",
    { className: compact ? "ui-empty compact" : "ui-empty" },
    tile,
    el("p", { className: "ui-empty-title", textContent: title }),
    text ? el("p", { className: "ui-empty-text", textContent: text }) : null,
    button,
  );
}

// Tom tabel: én række med en tom tilstand over alle kolonner. options som emptyState (title er påkrævet).
export function emptyRow(colSpan, options) {
  return el("tr", {}, el("td", { colSpan, className: "empty" }, emptyState(options)));
}

// Skeleton-rækker i en tabel, mens data hentes.
export function skeletonRows(tbodyId, colSpan, rows = 3) {
  $(tbodyId).replaceChildren(
    ...Array.from({ length: rows }, (_, i) =>
      el("tr", { ariaHidden: "true" }, el("td", { colSpan }, el("span", { className: `skeleton skeleton-line${i % 2 ? " short" : " wide"}` }))),
    ),
  );
}

// Skeleton-kort i et grid af nøgletal (.stat), mens data hentes.
export function skeletonStats(containerId, count = 4) {
  $(containerId).replaceChildren(
    ...Array.from({ length: count }, () =>
      el("div", { className: "stat skeleton-card", ariaHidden: "true" }, el("span", { className: "skeleton skeleton-line short" }), el("span", { className: "skeleton skeleton-line tall" })),
    ),
  );
}

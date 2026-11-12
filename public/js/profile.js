// Profil-siden (profile.html): den indloggede brugers egne oplysninger og præferencer (GET/PUT /api/profile,
// api/profile-page.ts). "Gem ændringer" er aktiv, når formularen afviger fra det gemte. Profilbilledet uploades med det samme
// (POST/DELETE /api/me/avatar). Alt indhold sættes som tekst, aldrig som HTML.

const $ = (id) => document.getElementById(id);
const form = $("profile-form");
const saveButton = $("profile-save");
const FLAGS = { da: "🇩🇰", en: "🇬🇧" };
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/svg+xml", "image/webp"];
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;

let me = null;
let saved = null;
let agents = [];

function notify(text, kind = "error") {
  const notice = $("notice");
  notice.className = kind === "success" ? "notice success" : "notice";
  notice.textContent = text || "";
  notice.hidden = !text;
  if (text) notice.scrollIntoView({ block: "nearest" });
}

async function api(path, options = {}) {
  const res = await fetch(path, { ...options, headers: options.body instanceof FormData ? options.headers : { "Content-Type": "application/json", ...(options.headers || {}) } });
  if (res.status === 401) {
    window.location.href = "/login";
    throw new Error("Ikke logget ind");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Noget gik galt (${res.status}).`);
  return data;
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  Object.assign(node, props);
  node.append(...children.filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

// ---------- Formularens værdier ----------

function values() {
  const f = form.elements;
  return {
    fullName: f.fullName.value.trim() || null,
    title: f.title.value.trim() || null,
    signature: f.signature.value.trim() || null,
    language: f.language.value,
    notifications: { inApp: f.inApp.checked, email: f.email_notifications.checked },
    agentStatusFrequency: f.agentStatusFrequency.value || "daily",
    agentUpdates: Object.fromEntries(agents.map((a) => [a.slug, form.querySelector(`[data-agent="${a.slug}"]`).checked])),
    awayMode: f.awayMode.checked,
    awayDelegateUserId: f.awayDelegateUserId.value || null,
  };
}

const dirty = () => saved !== null && JSON.stringify(values()) !== JSON.stringify(saved);
function updateSave() {
  saveButton.disabled = !dirty();
  $("language-flag").textContent = FLAGS[form.elements.language.value] ?? "🌐";
}

function fill(profile, colleagues) {
  const f = form.elements;
  f.fullName.value = profile.fullName ?? "";
  f.title.value = profile.title ?? "";
  f.email.value = profile.email;
  f.signature.value = profile.signature ?? "";
  f.language.value = profile.language;
  f.inApp.checked = profile.notifications.inApp;
  f.email_notifications.checked = profile.notifications.email;
  f.push.checked = profile.notifications.push;
  f.teams.checked = profile.notifications.teams;
  for (const radio of form.querySelectorAll('input[name="agentStatusFrequency"]')) radio.checked = radio.value === profile.agentStatusFrequency;
  f.awayMode.checked = profile.awayMode;
  if (colleagues) {
    f.awayDelegateUserId.replaceChildren(el("option", { value: "", textContent: colleagues.length ? "Vælg en kollega" : "Ingen andre brugere i organisationen" }), ...colleagues.map((c) => el("option", { value: c.id, textContent: c.name })));
  }
  f.awayDelegateUserId.value = profile.awayDelegateUserId ?? "";
  renderAgents(profile.agentUpdates);
  saved = values();
  updateSave();
}

// Aktive agenter med en kontakt hver; en agent er til, medmindre brugeren har slået den fra.
function renderAgents(updates) {
  const list = $("agent-list");
  if (!agents.length) {
    list.replaceChildren(el("p", { className: "empty-state agents-empty", textContent: "Ingen aktive agenter endnu. Agenterne sættes op og aktiveres på Agenter-siden." }));
    return;
  }
  list.replaceChildren(
    ...agents.map((agent) => {
      const toggle = el("input", { type: "checkbox", checked: updates[agent.slug] !== false });
      toggle.dataset.agent = agent.slug;
      toggle.setAttribute("role", "switch");
      toggle.setAttribute("aria-label", `Statusopdateringer fra ${agent.name}`);
      return el("label", { className: "switch-row" }, el("span", { className: "agent-row" }, el("span", { className: `agent-dot tone-${agent.tone}`, textContent: agent.name.charAt(0) }), el("strong", { textContent: agent.name })), toggle);
    }),
  );
}

form.addEventListener("input", updateSave);
form.addEventListener("change", updateSave);

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!dirty()) return;
  saveButton.disabled = true;
  saveButton.textContent = "Gemmer…";
  try {
    const { profile } = await api("/api/profile", { method: "PUT", body: JSON.stringify(values()) });
    fill(profile);
    me.displayName = profile.fullName;
    renderMe();
    notify("Profilen er gemt.", "success");
  } catch (err) {
    notify(err.message);
    updateSave();
  } finally {
    saveButton.textContent = "Gem ændringer";
  }
});

// Advar, hvis man forlader siden med ugemte ændringer.
window.addEventListener("beforeunload", (event) => {
  if (dirty()) event.preventDefault();
});

// ---------- Profilbillede ----------

function renderMe() {
  renderAvatar($("profile-avatar"), me);
  $("avatar-remove").hidden = !me.avatarUrl;
}

$("avatar-upload").addEventListener("click", () => $("avatar-file").click());
$("avatar-file").addEventListener("change", async (event) => {
  const [file] = event.target.files;
  event.target.value = "";
  if (!file) return;
  if (!IMAGE_TYPES.includes(file.type)) return notify("Billedet skal være PNG, JPG, SVG eller WebP.");
  if (file.size > MAX_IMAGE_BYTES) return notify("Billedet er for stort (max 2 MB).");
  const body = new FormData();
  body.append("avatar", file);
  try {
    const data = await api("/api/me/avatar", { method: "POST", body });
    me.avatarUrl = data.avatarUrl;
    renderMe();
    notify("Profilbilledet er opdateret.", "success");
  } catch (err) {
    notify(err.message);
  }
});
$("avatar-remove").addEventListener("click", async () => {
  if (!confirm("Fjern dit profilbillede?")) return;
  try {
    await api("/api/me/avatar", { method: "DELETE" });
    me.avatarUrl = null;
    renderMe();
    notify("Profilbilledet er fjernet.", "success");
  } catch (err) {
    notify(err.message);
  }
});

// ---------- Start ----------

(async function start() {
  try {
    const [meData, data] = await Promise.all([api("/api/me"), api("/api/profile")]);
    me = meData;
    agents = data.agents;
    applyOrgColors(me.theme || {});
    applyOrgFavicon(me.theme || {});
    const companyName = me.theme?.companyName?.trim();
    if (companyName) $("brand-name").textContent = companyName;
    renderMe();
    fill(data.profile, data.colleagues);
    form.removeAttribute("aria-busy");
  } catch (err) {
    console.warn("Profilen kunne ikke hentes:", err);
    notify(err.message);
  }
})();

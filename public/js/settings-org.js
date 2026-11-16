// Virksomhedens indstillinger (GET/PUT /api/settings, api/settings-page.ts): Virksomhed, Brugere og roller (for brugere uden
// administratoradgang og rollebeskrivelserne), Sprog og region, globale agentgrænser og Sikkerhed. Alle kan se dem; kun
// administratorer kan gemme (serveren tjekker det også). Hver formular har sin egen Gem-knap.

import { $, api, el, isAdmin, isPlatformAdmin, notify, ROLE_NAMES, run, shortDateFormat, validImage } from "./settings-common.js";

let current = null;
let loading = null;

// Data hentes én gang pr. fanevisning (force), ellers genbruges det seneste svar.
async function settings({ force = false } = {}) {
  if (force || (!current && !loading)) loading = api("/api/settings").then((data) => ((current = data), (loading = null), data));
  return current && !force ? current : loading;
}

const kroner = new Intl.NumberFormat("da-DK", { maximumFractionDigits: 0 });

// Formularens felter låses for brugere uden administratoradgang; Gem-knapperne skjules, og en note forklarer hvorfor.
function lock(form, editable) {
  for (const field of form.elements) if (field.type !== "button" || field.dataset.edit !== undefined) field.disabled = !editable;
  for (const node of form.querySelectorAll("[data-edit]")) node.hidden = !editable;
  const note = form.querySelector(".readonly-note");
  if (note) note.hidden = editable;
}

async function save(form, button, body, message) {
  await run(button, async () => {
    current = await api("/api/settings", { method: "PUT", body: JSON.stringify(body) });
    notify(message, "success");
    fill(form);
  });
}

const FILLERS = {};
function fill(form) {
  FILLERS[form.id]?.(current);
}

// ---------- Virksomhed ----------

function renderLogo(url) {
  const box = $("company-logo");
  box.replaceChildren(url ? el("img", { src: url, alt: "" }) : el("span", { textContent: "Logo" }));
  box.classList.toggle("empty", !url);
}

FILLERS["company-form"] = (data) => {
  const f = $("company-form").elements;
  f.name.value = data.company.name;
  f.cvr.value = data.company.cvr;
  f.address.value = data.company.address;
  f.departments.value = data.company.departments.join(", ");
  renderLogo(data.company.logoUrl);
  lock($("company-form"), data.canEdit);
};

export async function loadCompany() {
  await settings({ force: true });
  FILLERS["company-form"](current);
}

$("company-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const f = event.target.elements;
  const name = f.name.value.trim();
  if (!name) return notify("Virksomheden skal have et navn.");
  const departments = f.departments.value.split(",").map((d) => d.trim()).filter(Boolean);
  save(event.target, event.submitter, { company: { name, cvr: f.cvr.value.trim(), address: f.address.value.trim(), departments } }, "Virksomhedens oplysninger er gemt.");
});

$("company-logo-upload").addEventListener("click", () => $("company-logo-file").click());
$("company-logo-file").addEventListener("change", (event) => {
  const [file] = event.target.files;
  event.target.value = "";
  if (!file || !validImage(file)) return;
  run($("company-logo-upload"), async () => {
    const body = new FormData();
    body.append("logo", file);
    const { logoUrl } = await api("/api/settings/logo", { method: "POST", body });
    if (current) current.company.logoUrl = logoUrl;
    renderLogo(logoUrl);
    notify("Logoet er opdateret.", "success");
  });
});

// ---------- Brugere (for brugere uden administratoradgang; administratorer har den fulde brugeradministration) ----------

const STATUS = { active: ["Aktiv", "badge success"], invited: ["Inviteret", "badge"], deactivated: ["Deaktiveret", "badge danger"] };

function initials(name) {
  const parts = String(name || "?").split(/[\s@._-]+/).filter(Boolean);
  return ((parts[0]?.[0] || "?") + (parts.length > 1 ? parts.at(-1)[0] : "")).toUpperCase();
}

export async function loadMembers() {
  const data = await settings({ force: true });
  $("members-body").replaceChildren(
    ...data.members.map((m) => {
      const [label, cls] = STATUS[m.status] ?? STATUS.active;
      const who = el("div", { className: "member" }, el("span", { className: "avatar", textContent: initials(m.name) }), el("span", { className: "member-text" }, el("strong", { textContent: m.name }), el("small", { className: "muted", textContent: m.email })));
      return el(
        "tr",
        {},
        el("td", {}, who),
        el("td", { textContent: ROLE_NAMES[m.role] || m.role }),
        el("td", {}, el("span", { className: cls, textContent: label })),
        el("td", { className: "muted", textContent: m.lastActiveAt ? shortDateFormat.format(new Date(m.lastActiveAt)) : "–" }),
      );
    }),
  );
}

$("invite-info").addEventListener("click", () =>
  notify(isPlatformAdmin() ? "Brug Invitér bruger under brugeradministrationen." : "Nye brugere inviteres af ABSALO indtil videre. Skriv til os under Abonnement → Support & feedback med navn og email.", "success"),
);

// ---------- Roller ----------

const ROLES = [
  ["Ejer / direktør", "Alt inkl. økonomi og alle projekter"],
  ["Økonomi", "Økonomi, fakturering, debitorer og kreditorer"],
  ["Projektleder", "Egne projekter, tilbud og relevante agenter"],
  ["Kalkulatør", "Tilbud, kalkulationer og udbud"],
  ["Sjakbajs / montør", "Mobil: registrering, fotos, dagbog, mangler"],
  ["Ekstern", "Begrænset adgang til udvalgte dokumenter og godkendelser"],
];

export async function loadRoles() {
  $("role-list").replaceChildren(...ROLES.map(([name, text]) => el("li", { className: "role-row" }, el("strong", { textContent: name }), el("span", { className: "muted", textContent: text }))));
}

// ---------- Sprog ----------

FILLERS["language-form"] = (data) => {
  for (const radio of $("language-form").elements.language) radio.checked = radio.value === data.language;
  lock($("language-form"), data.canEdit);
};

export async function loadLanguage() {
  await settings({ force: true });
  FILLERS["language-form"](current);
}

$("language-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const language = event.target.elements.language.value;
  save(event.target, event.submitter, { language }, "Sproget er gemt.");
});

// ---------- Agentgrænser ----------

function showLimit() {
  const value = Number($("agent-limits-form").elements.approvalLimit.value);
  $("approval-limit-value").textContent = `${kroner.format(value)} kr.`;
}
$("agent-limits-form").elements.approvalLimit.addEventListener("input", showLimit);

FILLERS["agent-limits-form"] = (data) => {
  const f = $("agent-limits-form").elements;
  f.approvalLimit.value = String(data.agents.approvalLimit);
  f.autonomy.value = data.agents.autonomy;
  f.defaultApproverId.replaceChildren(
    el("option", { value: "", textContent: "Ingen fast godkender" }),
    ...data.members.filter((m) => m.status !== "deactivated").map((m) => el("option", { value: m.id, textContent: m.name })),
  );
  f.defaultApproverId.value = data.agents.defaultApproverId ?? "";
  showLimit();
  lock($("agent-limits-form"), data.canEdit);
};

export async function loadAgentLimits() {
  await settings({ force: true });
  FILLERS["agent-limits-form"](current);
}

$("agent-limits-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const f = event.target.elements;
  save(event.target, event.submitter, { agents: { approvalLimit: Number(f.approvalLimit.value), autonomy: f.autonomy.value, defaultApproverId: f.defaultApproverId.value || null } }, "Agentgrænserne er gemt.");
});

// ---------- Sikkerhed ----------

FILLERS["security-form"] = (data) => {
  const f = $("security-form").elements;
  for (const key of ["mfa", "sso", "retention10y"]) f[key].checked = data.security[key];
  lock($("security-form"), data.canEdit);
};

export async function loadSecurity() {
  await settings({ force: true });
  FILLERS["security-form"](current);
}

$("security-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const f = event.target.elements;
  save(event.target, event.submitter, { security: { mfa: f.mfa.checked, sso: f.sso.checked, retention10y: f.retention10y.checked } }, "Sikkerhedsindstillingerne er gemt.");
});

// Brugerlisten for administratorer ligger i settings-users.js; denne vises kun for andre.
export const showMembers = () => !isAdmin();

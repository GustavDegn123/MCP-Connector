// Profil, udseende, abonnement og support & feedback.

import { $, api, isPlatformAdmin, notify, PLAN_NAMES, ROLE_NAMES, run, shortDateFormat, state, validImage } from "./settings-common.js";
// =====================================================================
// Profil
// =====================================================================

function renderProfileAvatar() {
  renderAvatar($("profile-avatar"), state.me);
  $("avatar-remove").hidden = !state.me.avatarUrl;
  initUserMenu(state.me);
}

export async function loadProfile() {
  const f = $("profile-form").elements;
  f.displayName.value = state.me.displayName || "";
  f.email.value = state.me.email;
  $("profile-role").textContent = ROLE_NAMES[state.me.role] || state.me.role;
  $("profile-org").textContent = state.me.organization?.name || "";
  $("profile-org-wrap").hidden = !state.me.organization;
  renderProfileAvatar();
}

$("profile-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const displayName = event.target.elements.displayName.value.trim();
  run(event.submitter, async () => {
    const data = await api("/api/me", { method: "PATCH", body: JSON.stringify({ displayName }) });
    state.me.displayName = data.displayName;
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
    state.me.avatarUrl = data.avatarUrl;
    renderProfileAvatar();
    notify("Profilbilledet er opdateret.", "success");
  });
});

$("avatar-remove").addEventListener("click", (event) => {
  if (!confirm("Fjern dit profilbillede?")) return;
  run(event.currentTarget, async () => {
    await api("/api/me/avatar", { method: "DELETE" });
    state.me.avatarUrl = null;
    renderProfileAvatar();
    notify("Profilbilledet er fjernet.", "success");
  });
});

// =====================================================================
// Udseende, abonnement, support
// =====================================================================

export async function loadAppearance() {
  for (const radio of document.querySelectorAll('input[name="scheme"]')) radio.checked = radio.value === getColorScheme();
}
for (const radio of document.querySelectorAll('input[name="scheme"]')) {
  radio.addEventListener("change", () => setColorScheme(radio.value));
}
document.addEventListener("colorschemechange", loadAppearance);

export async function loadSubscription() {
  const org = state.me.organization;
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

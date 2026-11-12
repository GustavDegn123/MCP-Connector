// Udseende (tema), abonnement og support & feedback. Profilen har sin egen side (profile.js).

import { $, api, isPlatformAdmin, notify, PLAN_NAMES, run, shortDateFormat, state } from "./settings-common.js";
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

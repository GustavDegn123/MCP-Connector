// Velkomstguide: velkomst → forbind systemer → klar med forslag. Forbindelserne bruger de samme flows som
// indstillingerne; ?return=onboarding sender brugeren tilbage hertil med fx ?google=connected.

const STEPS = ["welcome", "connect", "done"];
const RESULTS = {
  connected: ["success", "er forbundet."],
  partial: ["success", "er forbundet, men ikke alle tilladelser blev givet."],
  cancelled: ["error", "– forbindelsen blev annulleret."],
  expired: ["error", "– forbindelsen udløb. Prøv igen."],
  error: ["error", "– forbindelsen fejlede. Prøv igen."],
};

let me = null;

function showStep(step) {
  const index = STEPS.indexOf(step);
  for (const section of document.querySelectorAll("section[data-step]")) section.hidden = section.dataset.step !== step;
  for (const item of document.querySelectorAll(".progress li")) {
    const i = STEPS.indexOf(item.dataset.step);
    item.classList.toggle("done", i < index);
    item.classList.toggle("current", i === index);
    if (i === index) item.setAttribute("aria-current", "step");
    else item.removeAttribute("aria-current");
  }
  if (step === "connect") renderConnectors();
  if (step === "done") loadSuggestions();
  const url = new URL(window.location.href);
  url.search = step === "welcome" ? "" : `?step=${step}`;
  history.replaceState(null, "", url);
}

function isConnected(key, c) {
  if (!c) return false;
  if (key === "outlook") return Boolean(c.outlook);
  return Boolean(c[key]?.connected);
}

function renderConnectors() {
  const enabled = (me?.enabledPersonalConnectors || []).filter((key) => CONNECTOR_META[key]);
  document.getElementById("no-connectors").hidden = enabled.length > 0;
  const cards = enabled.map((key) => {
    const meta = CONNECTOR_META[key];
    const connected = isConnected(key, me.connectors);
    const card = document.createElement("div");
    card.className = connected ? "connector-card connected" : "connector-card";

    const icon = document.createElement("span");
    icon.className = "connector-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = meta.icon;

    const info = document.createElement("div");
    info.className = "connector-info";
    const name = document.createElement("strong");
    name.textContent = meta.name;
    const services = document.createElement("small");
    services.textContent = meta.services;
    info.append(name, services);
    card.append(icon, info);

    if (connected) {
      const state = document.createElement("span");
      state.className = "connector-state";
      state.textContent = meta.connectUrl ? "✓ Forbundet" : "✓ Klar";
      card.append(state);
    } else if (meta.connectUrl) {
      const link = document.createElement("a");
      link.className = "button";
      link.href = `${meta.connectUrl}?return=onboarding`;
      link.textContent = "Forbind";
      card.append(link);
    } else {
      const state = document.createElement("span");
      state.className = "connector-state";
      state.textContent = "Sættes op af administrator";
      card.append(state);
    }
    return card;
  });
  document.getElementById("connector-grid").replaceChildren(...cards);
}

async function loadSuggestions() {
  const list = document.getElementById("suggestions");
  try {
    const res = await fetch("/api/suggestions");
    if (!res.ok) throw new Error();
    const { questions } = await res.json();
    list.replaceChildren(
      ...questions.slice(0, 3).map((q) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "suggestion";
        const icon = CONNECTOR_META[q.connector]?.icon;
        if (icon) {
          const badge = document.createElement("span");
          badge.className = "suggestion-icon";
          badge.setAttribute("aria-hidden", "true");
          badge.textContent = icon;
          button.append(badge);
        }
        button.append(q.text);
        button.addEventListener("click", () => finish(`/chat?q=${encodeURIComponent(q.text)}`));
        return button;
      }),
    );
  } catch {
    document.getElementById("done-lead").textContent = "Stil dit første spørgsmål i chatten.";
    list.replaceChildren();
  }
}

// Guiden markeres som gennemført, så den ikke vises automatisk igen; chatten åbnes uanset om det lykkes.
async function finish(target = "/chat") {
  try {
    await fetch("/api/me/onboarding", { method: "POST" });
  } catch {}
  window.location.href = target;
}

for (const button of document.querySelectorAll("[data-go]")) {
  button.addEventListener("click", () => showStep(button.dataset.go));
}
for (const link of document.querySelectorAll("[data-finish]")) {
  link.addEventListener("click", (event) => {
    event.preventDefault();
    finish();
  });
}

async function start() {
  const params = new URLSearchParams(window.location.search);
  try {
    const res = await fetch("/api/me");
    if (res.status === 401) return void (window.location.href = "/login");
    me = await res.json();
  } catch {
    me = null;
  }
  if (me) {
    applyOrgColors(me.theme);
    applyOrgFavicon(me.theme);
    const company = me.theme?.companyName?.trim();
    if (company) document.getElementById("brand").textContent = company;
    const first = userDisplayName(me).split(/\s+/)[0];
    if (first) document.getElementById("welcome-title").textContent = `Velkommen, ${first}`;
  }

  // Tilbage fra en connector: vis resultatet på forbindelsestrinnet.
  const result = Object.keys(CONNECTOR_META).find((key) => RESULTS[params.get(key)]);
  if (result) {
    const [kind, text] = RESULTS[params.get(result)];
    showStep("connect");
    showNotice(kind, `${CONNECTOR_META[result].name} ${text}`);
    return;
  }
  showStep(STEPS.includes(params.get("step")) ? params.get("step") : "welcome");
}

start();

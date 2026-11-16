// Forbindelser: brugerens egne connectors, e-conomic-tokens og datasynkronisering.

import { $, api, el, emptyState, isPlatformAdmin, notify, run, shortDateFormat, state } from "./settings-common.js";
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
  { key: "eregnskab", name: "e-Regnskab", services: "Kunder, tilbud, aftaler, fakturaer, tid og lager", connectUrl: null, dialog: "eregnskab",
    connected: (c) => Boolean(c.eregnskab?.connected),
    detail: (c) => `${c.eregnskab.companyName || "e-Regnskab"}${c.eregnskab.demo ? " (demo mode)" : ""}` },
  { key: "ordrestyring", name: "Ordrestyring.dk", services: "Sager, kunder, timer, materialer, fakturaer og kalender", connectUrl: null, dialog: "ordrestyring",
    connected: (c) => Boolean(c.ordrestyring?.connected),
    detail: (c) => `${c.ordrestyring.companyName || "Ordrestyring.dk"}${c.ordrestyring.demo ? " (demo mode)" : ""}` },
  { key: "minuba", name: "Minuba", services: "Ordrer, kunder, timer, udgifter, fakturaer, ekstraarbejde og kalkulation", connectUrl: null, dialog: "minuba",
    connected: (c) => Boolean(c.minuba?.connected),
    detail: (c) => `${c.minuba.companyName || "Minuba"}${c.minuba.demo ? " (demo mode)" : ""}` },
];

export async function refreshMe() {
  state.me = await api("/api/me");
}

function renderConnections() {
  const c = state.me.connectors;
  const enabled = state.me.enabledPersonalConnectors || [];
  if (!c) {
    $("connection-list").replaceChildren(
      emptyState({ icon: "alert", title: "Kunne ikke hente forbindelser", text: "Prøv at genindlæse siden.", action: { label: "Genindlæs", onClick: () => window.location.reload() } }),
    );
    return;
  }
  // Kun de systemer, organisationen har slået til (enabled_personal_connectors); resten vises slet ikke.
  const visible = CONNECTIONS.filter((def) => enabled.includes(def.key));
  if (!visible.length) {
    $("connection-list").replaceChildren(
      emptyState({ icon: "plug", title: "Ingen forbindelser slået til", text: "Din organisation har endnu ikke slået nogen systemer til. Kontakt din administrator." }),
    );
    return;
  }
  const cards = visible.map((def) => {
    const connected = def.connected(c);
    const since = state.me.connectedAt?.[def.key];
    let stateText = "Ikke forbundet";
    if (connected) stateText = `Forbundet${since ? ` siden ${shortDateFormat.format(new Date(since))}` : ""}`;

    const actions = el("div", { className: "button-row" });
    const adminManaged = (state.me.adminManagedConnectors || []).includes(def.key) && !isPlatformAdmin();
    if (connected && adminManaged) {
      actions.append(connectButton(def, "Forbind igen", "secondary small"));
      actions.append(el("small", { className: "muted", textContent: "Afbrydes af administrator" }));
    } else if (connected) {
      actions.append(connectButton(def, "Forbind igen", "secondary small"));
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
    } else {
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

  $("connection-list").replaceChildren(...cards);
}

function connectButton(def, label, className) {
  if (def.connectUrl) return el("a", { className: `button ${className}`, href: `${def.connectUrl}?return=settings`, textContent: label });
  const button = el("button", { type: "button", className, textContent: label });
  button.addEventListener("click", () => (KEY_DIALOGS[def.dialog] ?? openEconomicDialog)());
  return button;
}

export async function loadConnections() {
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
    $("sync-status").replaceChildren(
      emptyState({ icon: "sync", title: "Ingen synkroniseret data endnu", text: "Forbind Dinero eller e-conomic ovenfor, så hentes kunder, fakturaer og produkter automatisk." }),
    );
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

// --- e-Regnskab, Ordrestyring og Minuba: API-nøgle(r), eller tomme felter for demo mode. "Test forbindelse" tester uden at gemme ---
// Dialogerne har samme opbygning (#<key>-dialog, -form, -error, -result, -cancel, -test, -save) og API (/api/<key>-connection).
// Alle udfyldte felter i formularen sendes med deres name (apiKey, og for Minuba også authKey).

function apiKeyDialog(key, name) {
  const dialog = $(`${key}-dialog`);
  const form = $(`${key}-form`);
  const error = $(`${key}-error`);
  const result = $(`${key}-result`);

  // POST til test eller gem; kaster med serverens besked, hvis nøglerne afvises.
  async function postKey(path) {
    const fields = [...form.elements].filter((input) => input.name && input.value.trim()).map((input) => [input.name, input.value.trim()]);
    const res = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(Object.fromEntries(fields)) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) throw new Error(data.error || data.message || `Kunne ikke forbinde til ${name}.`);
    return data;
  }

  function showResult(data) {
    error.hidden = true;
    result.textContent = data.demo ? `${data.message}. Firma: ${data.companyName}.` : data.message;
    result.hidden = false;
  }

  function showError(err) {
    console.warn(`${name} kunne ikke forbindes:`, err);
    result.hidden = true;
    error.textContent = err.message;
    error.hidden = false;
  }

  $(`${key}-cancel`).addEventListener("click", () => dialog.close());

  $(`${key}-test`).addEventListener("click", (event) =>
    run(event.currentTarget, async () => {
      try {
        showResult(await postKey(`/api/${key}-connection/test`));
      } catch (err) {
        showError(err);
      }
    }),
  );

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const save = $(`${key}-save`);
    save.disabled = true;
    save.textContent = "Forbinder…";
    try {
      const data = await postKey(`/api/${key}-connection`);
      dialog.close();
      notify(data.demo ? `${data.message} (${data.companyName}).` : `${data.message}.`, "success");
      await loadConnections();
    } catch (err) {
      showError(err);
    } finally {
      save.disabled = false;
      save.textContent = "Forbind";
    }
  });

  return () => {
    form.reset();
    error.hidden = true;
    result.hidden = true;
    dialog.showModal();
  };
}

const KEY_DIALOGS = { eregnskab: apiKeyDialog("eregnskab", "e-Regnskab"), ordrestyring: apiKeyDialog("ordrestyring", "Ordrestyring.dk"), minuba: apiKeyDialog("minuba", "Minuba") };

// Resultat fra OAuth-callbacks: /settings?google=connected#connections
const RESULT_TEXT = {
  connected: (name) => ["success", `${name} er forbundet.`],
  partial: (name) => ["error", `${name} er forbundet, men ikke alle tilladelser blev givet. Forbind igen og sæt flueben ved alle.`],
  cancelled: (name) => ["error", `Forbindelsen til ${name} blev annulleret.`],
  expired: (name) => ["error", `Forbindelsen til ${name} skal startes herfra. Prøv igen.`],
  error: (name) => ["error", `Forbindelsen til ${name} fejlede. Prøv igen.`],
};

export function connectionResult() {
  const params = new URLSearchParams(window.location.search);
  let result = null;
  for (const def of CONNECTIONS) {
    const text = RESULT_TEXT[params.get(def.key)];
    if (text) result = text(def.name);
  }
  if (params.toString()) history.replaceState(null, "", `${window.location.pathname}${window.location.hash}`);
  return result;
}

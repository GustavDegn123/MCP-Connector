// AI Usage (kun platform admin): præcis token-tracking pr. AI-kald fra ai_usage_logs via GET /api/admin/ai-usage.
// Filtre på periode (måned med data eller egen dato-range) og model; de opdaterer alle sektioner. Org-tabel med perioden og
// perioden før, drill-down pr. opgavetype og bruger, forbrug pr. model, platformens forbrug pr. dag og CSV-eksport.

import { $, api, dayFormat, el, emptyRow, emptyState, formatTokens, notify, numberFormat, skeletonRows, skeletonStats, stat } from "./settings-common.js";

// Priser er i USD; vist i DKK med en fast kurs.
const USD_TO_DKK = 7;
const dkkFormat = new Intl.NumberFormat("da-DK", { style: "currency", currency: "DKK", minimumFractionDigits: 2, maximumFractionDigits: 2 });
const percentFormat = new Intl.NumberFormat("da-DK", { style: "percent", maximumFractionDigits: 0, signDisplay: "exceptZero" });
const monthFormat = new Intl.DateTimeFormat("da-DK", { month: "long", year: "numeric", timeZone: "UTC" });
const rangeDayFormat = new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const activeFormat = new Intl.DateTimeFormat("da-DK", { dateStyle: "medium", timeStyle: "short" });
const dkk = (usd) => dkkFormat.format(usd * USD_TO_DKK);
const monthName = (key) => monthFormat.format(new Date(`${key}-01T00:00:00Z`));

const TASK_NAMES = {
  chat: "Chat",
  title_generation: "Samtaletitler",
  classification: "Klassificering",
  routing: "Routing",
  inbox_scan: "Indbakke-udtræk",
  quote_generation: "Tilbud",
  email_draft: "Mailudkast",
  complex_analysis: "Analyse",
};
const MODEL_NAMES = { "claude-haiku-5-5": "Haiku 5.5", "claude-haiku-4-5": "Haiku 4.5", "claude-sonnet-5-5": "Sonnet 5.5", "claude-opus-5-5": "Opus 5.5" };
const modelName = (id) => MODEL_NAMES[id] ?? MODEL_NAMES[Object.keys(MODEL_NAMES).find((k) => id.startsWith(`${k}-`))] ?? id;
const BACKGROUND = "Baggrundsjobs (agenter)";

const CUSTOM = "custom";
let report = null;
let selectedOrgId = null;
// Seneste forespørgsel; et svar på en ældre forespørgsel (hurtige filterskift) ignoreres.
let requestId = 0;

const currentMonth = () => new Date().toISOString().slice(0, 7);

// Første og sidste dag i måneden "YYYY-MM" (begge med; API'et tager datoer som hele dage).
function monthBounds(key) {
  const [year, month] = key.split("-").map(Number);
  return { from: `${key}-01`, to: new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10) };
}

function selectedPeriod() {
  const value = $("ai-usage-period").value || currentMonth();
  if (value !== CUSTOM) return { ...monthBounds(value), label: monthName(value) };
  const from = $("ai-usage-from").value;
  const to = $("ai-usage-to").value;
  if (!from || !to || to < from) return null;
  return { from, to, label: `${rangeDayFormat.format(new Date(`${from}T00:00:00Z`))} – ${rangeDayFormat.format(new Date(`${to}T00:00:00Z`))}` };
}

// Periode-dropdownen: indeværende måned, alle måneder med data og "Egen periode".
function fillPeriods(months) {
  const select = $("ai-usage-period");
  const chosen = select.value || currentMonth();
  const keys = [...new Set([currentMonth(), ...months])].sort().reverse();
  select.replaceChildren(...keys.map((key) => el("option", { value: key, textContent: monthName(key) })), el("option", { value: CUSTOM, textContent: "Egen periode…" }));
  select.value = keys.includes(chosen) || chosen === CUSTOM ? chosen : currentMonth();
}

// Model-dropdownen: "Alle modeller" og modellerne brugt i perioden; et valgt filter bevares, også uden forbrug.
function fillModels(models) {
  const select = $("ai-usage-model");
  const chosen = select.value;
  const ids = [...new Set([...models, ...(chosen ? [chosen] : [])])].sort();
  select.replaceChildren(el("option", { value: "", textContent: "Alle modeller" }), ...ids.map((id) => el("option", { value: id, textContent: modelName(id) })));
  select.value = chosen;
}

export async function loadAiUsage() {
  if (!$("ai-usage-period").options.length) fillPeriods([]);
  const period = selectedPeriod();
  if (!period) return;
  const params = new URLSearchParams({ from: period.from, to: period.to });
  if ($("ai-usage-model").value) params.set("model", $("ai-usage-model").value);
  const id = ++requestId;
  skeletonStats("ai-usage-stats", 3);
  skeletonRows("ai-usage-orgs", 6, 4);
  const data = await api(`/api/admin/ai-usage?${params}`);
  if (id !== requestId) return;
  report = { ...data, label: period.label };
  fillPeriods(report.availableMonths);
  fillModels(report.availableModels);
  render();
}

const reload = () => loadAiUsage().catch((err) => notify(err.message));
$("ai-usage-period").addEventListener("change", () => {
  const custom = $("ai-usage-period").value === CUSTOM;
  $("ai-usage-custom").hidden = !custom;
  if (custom && !$("ai-usage-from").value) {
    // Forslag: indeværende måned til i dag.
    $("ai-usage-from").value = `${currentMonth()}-01`;
    $("ai-usage-to").value = new Date().toISOString().slice(0, 10);
  }
  reload();
});
for (const id of ["ai-usage-from", "ai-usage-to"]) {
  $(id).addEventListener("change", () => {
    if (!selectedPeriod()) return notify("Vælg en fra-dato og en til-dato, der ligger efter.");
    reload();
  });
}
$("ai-usage-model").addEventListener("change", reload);
$("ai-usage-export").addEventListener("click", () => {
  if (report) downloadCsv();
});

function change(current, previous) {
  if (!previous) return current ? "Ny" : "–";
  return percentFormat.format((current - previous) / previous);
}

const sumFields = (items) =>
  items.reduce(
    (total, item) => {
      for (const key of ["calls", "totalTokens", "costUsd", "platformKeyCostUsd"]) total[key] += item[key];
      return total;
    },
    { calls: 0, totalTokens: 0, costUsd: 0, platformKeyCostUsd: 0 },
  );

function previousLabel() {
  const start = new Date(report.previous.start);
  const end = new Date(new Date(report.previous.end).getTime() - 1);
  const wholeMonth = start.getUTCDate() === 1 && new Date(report.previous.end).getUTCDate() === 1;
  if (wholeMonth && start.getUTCMonth() === end.getUTCMonth() && start.getUTCFullYear() === end.getUTCFullYear()) {
    return monthName(start.toISOString().slice(0, 7));
  }
  return `${rangeDayFormat.format(start)} – ${rangeDayFormat.format(end)}`;
}

// Organisationernes rækker til tabellen og CSV'en: perioden og perioden før, dyreste først.
function orgRows() {
  const names = new Map(report.organizations.map((o) => [o.id, o.name]));
  const previous = new Map(report.previous.byOrg.map((o) => [o.orgId, o]));
  // Organisationer med forbrug i en af perioderne, plus de øvrige aktive (med 0).
  const ids = new Set([...report.monthly.map((m) => m.orgId), ...previous.keys(), ...report.organizations.filter((o) => o.active).map((o) => o.id)]);
  const rows = [...ids].map((orgId) => ({
    orgId,
    name: names.get(orgId) ?? "Ukendt organisation",
    now: sumFields(report.monthly.filter((m) => m.orgId === orgId)),
    before: previous.get(orgId) ?? sumFields([]),
  }));
  return rows.sort((a, b) => b.now.costUsd - a.now.costUsd || a.name.localeCompare(b.name, "da"));
}

function render() {
  const model = $("ai-usage-model").value;
  $("ai-usage-hint").textContent =
    `${report.label}${model ? ` · ${modelName(model)}` : ""}, sammenlignet med ${previousLabel()} (UTC). ` +
    `Priser er estimeret ud fra Anthropics listepriser og vist i DKK med kurs ${USD_TO_DKK}.`;
  $("ai-usage-prev-tokens-head").textContent = `Tokens ${previousLabel()}`;
  $("ai-usage-prev-dkk-head").textContent = `DKK ${previousLabel()}`;

  const now = sumFields(report.monthly);
  const before = sumFields(report.previous.byOrg);
  $("ai-usage-stats").replaceChildren(
    stat("Forbrug i perioden", dkk(now.costUsd), `${previousLabel()}: ${dkk(before.costUsd)} · ${change(now.costUsd, before.costUsd)}`),
    stat("Heraf på platformens nøgle", dkk(now.platformKeyCostUsd), `${dkk(now.costUsd - now.platformKeyCostUsd)} på organisationernes egne nøgler`),
    stat("Tokens i perioden", formatTokens(now.totalTokens), `${numberFormat.format(now.calls)} AI-kald`),
  );

  const rows = orgRows();
  $("ai-usage-orgs").replaceChildren(
    ...(rows.length
      ? rows.map((row) => {
          const tr = el(
            "tr",
            { className: "selectable", tabIndex: 0, title: "Vis forbrug per opgavetype og bruger" },
            el("td", { textContent: row.name }),
            el("td", { className: "num", textContent: formatTokens(row.now.totalTokens) }),
            el("td", { className: "num", textContent: dkk(row.now.costUsd) }),
            el("td", { className: "num", textContent: formatTokens(row.before.totalTokens) }),
            el("td", { className: "num", textContent: dkk(row.before.costUsd) }),
            el("td", { className: "num", textContent: change(row.now.costUsd, row.before.costUsd) }),
          );
          tr.dataset.orgId = row.orgId;
          tr.setAttribute("aria-selected", String(row.orgId === selectedOrgId));
          const select = () => showOrg(row.orgId, row.name);
          tr.addEventListener("click", select);
          tr.addEventListener("keydown", (event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              select();
            }
          });
          return tr;
        })
      : [emptyRow(6, { icon: "chart", title: "Intet AI-forbrug i perioden", text: "Forbruget vises her, når organisationerne har brugt chatten eller agenterne." })]),
  );

  const selected = rows.find((r) => r.orgId === selectedOrgId);
  if (selected) showOrg(selected.orgId, selected.name);
  else $("ai-usage-drilldown").hidden = true;
  renderModels();
  renderDaily();
}

function hbar(label, title, value, peak, detail) {
  const width = peak ? Math.max(1, (value / peak) * 100) : 0;
  return el(
    "li",
    {},
    el("code", { textContent: label, title }),
    el("span", { className: "track", ariaHidden: "true" }, el("i", { style: `width: ${width}%` })),
    el("span", { className: "num", textContent: detail }),
  );
}

const detail = (t) => `${dkk(t.costUsd)} · ${formatTokens(t.totalTokens)} tokens · ${numberFormat.format(t.calls)} kald`;

// Opgavetyperne for organisationen i hele perioden (summeret over månederne).
function orgTasks(orgId) {
  const byType = new Map();
  for (const t of report.byTask.filter((x) => x.orgId === orgId)) {
    const sum = byType.get(t.taskType) ?? { taskType: t.taskType, calls: 0, totalTokens: 0, costUsd: 0, platformKeyCostUsd: 0 };
    byType.set(t.taskType, { taskType: t.taskType, ...sumFields([sum, t]) });
  }
  return [...byType.values()].sort((a, b) => b.costUsd - a.costUsd);
}

const orgUsers = (orgId) => report.byUser.filter((u) => u.orgId === orgId);

function showOrg(orgId, name) {
  selectedOrgId = orgId;
  for (const tr of $("ai-usage-orgs").children) tr.setAttribute("aria-selected", String(tr.dataset.orgId === orgId));
  $("ai-usage-drilldown").hidden = false;

  const tasks = orgTasks(orgId);
  const peak = Math.max(0, ...tasks.map((t) => t.costUsd));
  $("ai-usage-tasks-title").textContent = `${name}: per opgavetype og bruger`;
  $("ai-usage-tasks-hint").textContent = `${report.label}. Søjlerne viser prisen; tokens og antal kald står til højre.`;
  $("ai-usage-tasks").replaceChildren(
    ...(tasks.length
      ? tasks.map((t) => hbar(TASK_NAMES[t.taskType] ?? t.taskType, t.taskType, t.costUsd, peak, detail(t)))
      : [el("li", {}, emptyState({ icon: "chart", title: "Intet forbrug i perioden", text: `${name} har ikke brugt AI i perioden.` }))]),
  );

  // Sorteret efter pris (faldende) af API'et.
  const users = orgUsers(orgId);
  $("ai-usage-users").replaceChildren(
    ...(users.length
      ? users.map((u) =>
          el(
            "tr",
            {},
            el("td", { textContent: u.userId ? (u.email ?? "Slettet bruger") : BACKGROUND, className: u.userId ? "" : "muted" }),
            el("td", { className: "num", textContent: formatTokens(u.totalTokens) }),
            el("td", { className: "num", textContent: dkk(u.costUsd) }),
            el("td", { className: "num", textContent: numberFormat.format(u.calls) }),
            el("td", { textContent: activeFormat.format(new Date(u.lastActiveAt)) }),
          ),
        )
      : [emptyRow(5, { icon: "users", title: "Ingen brugere med forbrug", text: "Ingen i organisationen har brugt AI i perioden." })]),
  );
}

function renderModels() {
  const models = report.byModel;
  const peak = Math.max(0, ...models.map((m) => m.costUsd));
  $("ai-usage-models").replaceChildren(
    ...(models.length
      ? models.map((m) => hbar(modelName(m.model), m.model, m.costUsd, peak, detail(m)))
      : [el("li", {}, emptyState({ icon: "chart", title: "Intet forbrug i perioden", text: "Ingen AI-kald matcher filtrene." }))]),
  );
}

// Platformens forbrug pr. dag (alle organisationer), alle dage i perioden til og med i dag.
function dailyTotals() {
  const perDay = new Map();
  for (const d of report.daily) {
    const day = perDay.get(d.date) ?? { costUsd: 0, totalTokens: 0, calls: 0 };
    day.costUsd += d.costUsd;
    day.totalTokens += d.totalTokens;
    day.calls += d.calls;
    perDay.set(d.date, day);
  }
  const days = [];
  const last = Math.min(new Date(report.end).getTime(), Date.now());
  for (const day = new Date(report.start); day.getTime() < last; day.setUTCDate(day.getUTCDate() + 1)) {
    const date = day.toISOString().slice(0, 10);
    days.push({ date, ...(perDay.get(date) ?? { costUsd: 0, totalTokens: 0, calls: 0 }) });
  }
  return days;
}

function renderDaily() {
  const days = dailyTotals();
  const peak = Math.max(0, ...days.map((d) => d.costUsd));
  $("ai-usage-bars").replaceChildren(
    ...days.map((d) => {
      const label = `${dayFormat.format(new Date(d.date))}: ${dkk(d.costUsd)}, ${numberFormat.format(d.totalTokens)} tokens`;
      const height = d.costUsd && peak ? Math.max(2, (d.costUsd / peak) * 100) : 0;
      const bar = el("div", { className: "bar", tabIndex: 0 }, el("i", { style: `height: ${height}%` }), el("span", { className: "tip", textContent: label }));
      bar.setAttribute("role", "listitem");
      bar.setAttribute("aria-label", label);
      bar.lastChild.setAttribute("aria-hidden", "true");
      return bar;
    }),
  );
  $("ai-usage-axis").replaceChildren(
    el("span", { textContent: days.length ? dayFormat.format(new Date(days[0].date)) : "" }),
    el("span", { textContent: `Maks ${dkk(peak)}/dag` }),
    el("span", { textContent: days.length > 1 ? dayFormat.format(new Date(days.at(-1).date)) : "" }),
  );
}

// --- CSV-eksport af den aktuelle visning ---
// Semikolon og decimalkomma, så filen åbner direkte i dansk Excel; BOM'en får Excel til at læse UTF-8 (æøå).

const csvNumber = new Intl.NumberFormat("da-DK", { useGrouping: false, maximumFractionDigits: 6 });

function csvCell(value) {
  if (typeof value === "number") return csvNumber.format(value);
  let text = String(value ?? "");
  // Formel-injektion: tekst, der starter med = + - @, kan ellers køres som formel i Excel.
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[;"\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function downloadCsv() {
  const model = $("ai-usage-model").value;
  const lines = [];
  const row = (...cells) => lines.push(cells.map(csvCell).join(";"));
  const money = (usd) => [usd, usd * USD_TO_DKK];

  row("AI Usage", report.label);
  row("Periode (UTC)", report.start, report.end);
  row("Forrige periode (UTC)", report.previous.start, report.previous.end);
  row("Model", model || "Alle modeller");
  row("Kurs USD→DKK", USD_TO_DKK);

  lines.push("");
  row("Organisationer");
  row("Organisation", "Tokens", "AI-kald", "USD", "DKK", "Tokens forrige periode", "USD forrige periode", "DKK forrige periode", "Ændring");
  for (const r of orgRows()) {
    row(r.name, r.now.totalTokens, r.now.calls, ...money(r.now.costUsd), r.before.totalTokens, ...money(r.before.costUsd), change(r.now.costUsd, r.before.costUsd));
  }

  lines.push("");
  row("Modeller");
  row("Model", "Tokens", "AI-kald", "USD", "DKK");
  for (const m of report.byModel) row(m.model, m.totalTokens, m.calls, ...money(m.costUsd));

  const selected = orgRows().find((r) => r.orgId === selectedOrgId);
  if (selected) {
    lines.push("");
    row(`Opgavetyper – ${selected.name}`);
    row("Opgavetype", "Tokens", "AI-kald", "USD", "DKK");
    for (const t of orgTasks(selected.orgId)) row(t.taskType, t.totalTokens, t.calls, ...money(t.costUsd));

    lines.push("");
    row(`Brugere – ${selected.name}`);
    row("Bruger", "Tokens", "AI-kald", "USD", "DKK", "Sidst aktiv (UTC)");
    for (const u of orgUsers(selected.orgId)) row(u.userId ? (u.email ?? "Slettet bruger") : BACKGROUND, u.totalTokens, u.calls, ...money(u.costUsd), u.lastActiveAt);
  }

  lines.push("");
  row("Platformens forbrug pr. dag");
  row("Dato", "Tokens", "AI-kald", "USD", "DKK");
  for (const d of dailyTotals()) row(d.date, d.totalTokens, d.calls, ...money(d.costUsd));

  const blob = new Blob(["﻿", lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
  const link = el("a", { href: URL.createObjectURL(blob), download: `ai-usage_${report.start.slice(0, 10)}_${report.end.slice(0, 10)}${model ? `_${model}` : ""}.csv` });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

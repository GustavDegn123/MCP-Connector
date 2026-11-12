// AI Usage (kun platform admin): præcis token-tracking pr. AI-kald fra ai_usage_logs via GET /api/admin/ai-usage.
// Org-tabel med denne og forrige måned, drill-down pr. opgavetype og platformens forbrug pr. dag.

import { $, api, dayFormat, el, emptyRow, emptyState, formatTokens, numberFormat, skeletonRows, skeletonStats, stat } from "./settings-common.js";

// Priser er i USD; vist i DKK med en fast kurs.
const USD_TO_DKK = 7;
const dkkFormat = new Intl.NumberFormat("da-DK", { style: "currency", currency: "DKK", minimumFractionDigits: 2, maximumFractionDigits: 2 });
const percentFormat = new Intl.NumberFormat("da-DK", { style: "percent", maximumFractionDigits: 0, signDisplay: "exceptZero" });
const monthFormat = new Intl.DateTimeFormat("da-DK", { month: "long", year: "numeric", timeZone: "UTC" });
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

let report = null;
let selectedOrgId = null;

export async function loadAiUsage() {
  skeletonStats("ai-usage-stats", 3);
  skeletonRows("ai-usage-orgs", 6, 4);
  report = await api("/api/admin/ai-usage?months=2");
  render();
}

function totalsFor(orgId, month) {
  return report.monthly.find((m) => m.orgId === orgId && m.month === month);
}

function change(current, previous) {
  if (!previous) return current ? "Ny" : "–";
  return percentFormat.format((current - previous) / previous);
}

function render() {
  const [previous, current] = report.months.length > 1 ? report.months.slice(-2) : [null, report.months[0]];
  $("ai-usage-hint").textContent = `${monthName(current)} sammenlignet med ${previous ? monthName(previous) : "–"} (UTC). Priser er estimeret ud fra Anthropics listepriser og vist i DKK med kurs ${USD_TO_DKK}.`;

  const sum = (month, field) => report.monthly.filter((m) => m.month === month).reduce((total, m) => total + m[field], 0);
  const costNow = sum(current, "costUsd");
  const platformNow = sum(current, "platformKeyCostUsd");
  $("ai-usage-stats").replaceChildren(
    stat("Forbrug denne måned", dkk(costNow), previous ? `forrige måned ${dkk(sum(previous, "costUsd"))} · ${change(costNow, sum(previous, "costUsd"))}` : null),
    stat("Heraf på platformens nøgle", dkk(platformNow), `${dkk(costNow - platformNow)} på organisationernes egne nøgler`),
    stat("Tokens denne måned", formatTokens(sum(current, "totalTokens")), `${numberFormat.format(sum(current, "calls"))} AI-kald`),
  );

  const names = new Map(report.organizations.map((o) => [o.id, o.name]));
  // Organisationer med forbrug i en af månederne, plus de øvrige aktive (med 0), dyreste først.
  const ids = new Set([...report.monthly.map((m) => m.orgId), ...report.organizations.filter((o) => o.active).map((o) => o.id)]);
  const rows = [...ids].map((orgId) => ({
    orgId,
    name: names.get(orgId) ?? "Ukendt organisation",
    now: totalsFor(orgId, current),
    before: previous ? totalsFor(orgId, previous) : undefined,
  }));
  rows.sort((a, b) => (b.now?.costUsd ?? 0) - (a.now?.costUsd ?? 0) || a.name.localeCompare(b.name, "da"));

  $("ai-usage-orgs").replaceChildren(
    ...(rows.length
      ? rows.map((row) => {
          const tr = el(
            "tr",
            { className: "selectable", tabIndex: 0, title: "Vis forbrug per opgavetype" },
            el("td", { textContent: row.name }),
            el("td", { className: "num", textContent: formatTokens(row.now?.totalTokens ?? 0) }),
            el("td", { className: "num", textContent: dkk(row.now?.costUsd ?? 0) }),
            el("td", { className: "num", textContent: formatTokens(row.before?.totalTokens ?? 0) }),
            el("td", { className: "num", textContent: dkk(row.before?.costUsd ?? 0) }),
            el("td", { className: "num", textContent: change(row.now?.costUsd ?? 0, row.before?.costUsd ?? 0) }),
          );
          tr.dataset.orgId = row.orgId;
          tr.setAttribute("aria-selected", String(row.orgId === selectedOrgId));
          const select = () => showTasks(row.orgId, row.name, current);
          tr.addEventListener("click", select);
          tr.addEventListener("keydown", (event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              select();
            }
          });
          return tr;
        })
      : [emptyRow(6, { icon: "chart", title: "Intet AI-forbrug endnu", text: "Forbruget vises her, når organisationerne har brugt chatten eller agenterne." })]),
  );

  if (selectedOrgId && ids.has(selectedOrgId)) showTasks(selectedOrgId, names.get(selectedOrgId) ?? "Ukendt organisation", current);
  renderDaily();
}

function showTasks(orgId, name, month) {
  selectedOrgId = orgId;
  for (const tr of $("ai-usage-orgs").children) tr.setAttribute("aria-selected", String(tr.dataset.orgId === orgId));

  const tasks = report.byTask.filter((t) => t.orgId === orgId && t.month === month);
  const peak = Math.max(0, ...tasks.map((t) => t.costUsd));
  $("ai-usage-drilldown").hidden = false;
  $("ai-usage-tasks-title").textContent = `Per opgavetype – ${name}`;
  $("ai-usage-tasks-hint").textContent = `${monthName(month)}. Søjlerne viser prisen; tokens og antal kald står til højre.`;
  $("ai-usage-tasks").replaceChildren(
    ...(tasks.length
      ? tasks.map((t) => {
          const width = peak ? Math.max(1, (t.costUsd / peak) * 100) : 0;
          return el(
            "li",
            {},
            el("code", { textContent: TASK_NAMES[t.taskType] ?? t.taskType, title: t.taskType }),
            el("span", { className: "track", ariaHidden: "true" }, el("i", { style: `width: ${width}%` })),
            el("span", { className: "num", textContent: `${dkk(t.costUsd)} · ${formatTokens(t.totalTokens)} tokens · ${numberFormat.format(t.calls)} kald` }),
          );
        })
      : [el("li", {}, emptyState({ icon: "chart", title: "Intet forbrug denne måned", text: `${name} har ikke brugt AI i ${monthName(month)}.` }))]),
  );
}

// Alle dage i perioden (også uden forbrug), summeret over organisationerne.
function renderDaily() {
  const perDay = new Map();
  for (const d of report.daily) {
    const day = perDay.get(d.date) ?? { costUsd: 0, totalTokens: 0 };
    day.costUsd += d.costUsd;
    day.totalTokens += d.totalTokens;
    perDay.set(d.date, day);
  }
  const days = [];
  for (const day = new Date(report.start); day <= new Date(report.end); day.setUTCDate(day.getUTCDate() + 1)) {
    const date = day.toISOString().slice(0, 10);
    days.push({ date, ...(perDay.get(date) ?? { costUsd: 0, totalTokens: 0 }) });
  }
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

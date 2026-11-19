// Brugerens eget forbrug (kroner mod planens budget, tilbud på starter) og platform-statistik (kun platform admin).

import { $, api, el, emptyRow, skeletonRows, skeletonStats, formatTokens, formatUsd, numberFormat, stat, toolList } from "./settings-common.js";
// =====================================================================
// Forbrug: kun procent af budgettet og tilbud; ingen kroner, tokens, USD eller modeller. GET /api/usage/me sender de rå tal
// i kroner, men siden viser kun andelen.
// =====================================================================

// Grøn under 70 %, gul fra 70 til 90 %, rød over 90 %.
const meterLevel = (percent) => (percent > 90 ? "high" : percent >= 70 ? "medium" : "low");

export async function loadUsage() {
  $("usage-hint").textContent = "Henter…";
  renderUsage(await api("/api/usage/me"));
}

function renderUsage({ budget, quotes }) {
  const bar = $("usage-budget-bar");
  if (!budget) {
    $("usage-hint").textContent = "Du er ikke tilknyttet en organisation, så der er intet forbrug at vise.";
    $("usage-budget-text").textContent = "";
    bar.hidden = true;
    $("usage-quotes-text").hidden = true;
    return;
  }
  $("usage-hint").textContent = "Dit forbrug af AI-assistenten og agenterne i denne kalendermåned. Det nulstilles den 1. i hver måned.";
  if (budget.limitDkk === null) {
    $("usage-budget-text").textContent = "Jeres plan har ingen grænse for AI-forbrug.";
    bar.hidden = true;
  } else {
    const raw = budget.limitDkk > 0 ? (budget.usedDkk / budget.limitDkk) * 100 : 100;
    // Kan gå lidt over 100 % inden for budgettets cache-minut; der vises højst 100 %.
    const percent = Math.min(100, Math.round(raw));
    $("usage-budget-text").textContent = `${percent}% brugt denne måned`;
    bar.hidden = false;
    bar.setAttribute("aria-valuemax", "100");
    bar.setAttribute("aria-valuenow", String(percent));
    bar.dataset.level = meterLevel(raw);
    bar.firstElementChild.style.width = `${percent}%`;
  }
  $("usage-quotes-text").hidden = !quotes;
  if (quotes) $("usage-quotes-text").textContent = `Du har brugt ${numberFormat.format(quotes.used)} af dine ${numberFormat.format(quotes.limit)} tilbud denne måned`;
}

export async function loadPlatformStats() {
  skeletonStats("platform-stats");
  skeletonRows("platform-orgs", 4);
  const [stats, summary] = await Promise.all([
    api("/api/admin/platform-stats"),
    api("/api/admin/usage/summary").then((data) => data.summary),
  ]);
  const { usage, users, organizations, conversations } = stats;
  $("platform-month").textContent = `Forbrug for ${usage.month} (UTC). Prisen er estimeret ud fra Anthropics listepriser.`;
  $("platform-stats").replaceChildren(
    stat("Tokens denne måned", formatTokens(usage.totalTokens), `${formatTokens(usage.inputTokens)} input · ${formatTokens(usage.outputTokens)} output`),
    stat("Estimeret pris", formatUsd(usage.estimatedCostUsd), `${numberFormat.format(usage.apiCalls)} AI-kald`),
    stat("Aktive brugere", numberFormat.format(users.activeLast30Days), `logget ind seneste 30 dage · ${numberFormat.format(users.active)} af ${numberFormat.format(users.total)} aktive konti`),
    stat("Organisationer", numberFormat.format(organizations.active), `aktive af ${numberFormat.format(organizations.total)}`),
    stat("Samtaler", numberFormat.format(conversations.total), "i alt"),
  );
  toolList($("platform-tools"), usage.topTools);
  const orgs = summary.organizations || [];
  $("platform-orgs").replaceChildren(
    ...(orgs.length
      ? orgs.map((o) => el(
          "tr",
          {},
          el("td", { textContent: o.name }),
          el("td", { className: "num", textContent: formatTokens(o.totalTokens) }),
          el("td", { className: "num", textContent: numberFormat.format(o.apiCalls) }),
          el("td", { className: "num", textContent: formatUsd(o.estimatedCostUsd) }),
        ))
      : [emptyRow(4, { icon: "chart", title: "Intet forbrug denne måned", text: "Forbruget pr. organisation vises her, når der er brugt tokens i måneden." })]),
  );
}

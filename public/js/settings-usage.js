// Forbrug for organisationen og platform-statistik.

import { $, api, dayFormat, el, emptyRow, skeletonRows, skeletonStats, formatTokens, formatUsd, notify, numberFormat, orgPath, orgQuery, stat, state, toolList, userCell } from "./settings-common.js";
// =====================================================================
// Forbrug
// =====================================================================

export async function loadUsage() {
  const orgId = state.contextOrgId;
  skeletonStats("usage-stats");
  skeletonRows("usage-users", 5);
  const period = $("usage-period").value;
  const [data, { users }] = await Promise.all([
    api(orgPath(`/usage?period=${period}`)),
    api(`/api/org/users?${orgQuery()}`),
  ]);
  if (orgId !== state.contextOrgId) return;
  renderUsage(data, users);
}

function renderUsage({ summary, usage }, users) {
  $("usage-hint").textContent = "Tal i UTC. Prisen er estimeret ud fra Anthropics listepriser per model.";
  $("usage-stats").replaceChildren(
    stat("Tokens i alt", formatTokens(summary.totalTokens), `${formatTokens(summary.inputTokens)} input · ${formatTokens(summary.outputTokens)} output`),
    stat("Estimeret pris", formatUsd(summary.estimatedCostUsd)),
    stat("AI-kald", numberFormat.format(summary.apiCalls)),
  );
  toolList($("usage-tools"), summary.topTools);

  const days = usage.daily;
  const peak = Math.max(0, ...days.map((d) => d.totalTokens));
  $("usage-bars").replaceChildren(
    ...days.map((d) => {
      const label = `${dayFormat.format(new Date(d.date))}: ${numberFormat.format(d.totalTokens)} tokens, ${numberFormat.format(d.apiCalls)} kald`;
      const height = d.totalTokens ? Math.max(2, (d.totalTokens / peak) * 100) : 0;
      const bar = el("div", { className: "bar", tabIndex: 0 }, el("i", { style: `height: ${height}%` }), el("span", { className: "tip", textContent: label }));
      bar.setAttribute("role", "listitem");
      bar.setAttribute("aria-label", label);
      bar.lastChild.setAttribute("aria-hidden", "true");
      return bar;
    }),
  );
  $("usage-axis").replaceChildren(
    el("span", { textContent: days.length ? dayFormat.format(new Date(days[0].date)) : "" }),
    el("span", { textContent: `Maks ${formatTokens(peak)} tokens/dag` }),
    el("span", { textContent: days.length > 1 ? dayFormat.format(new Date(days.at(-1).date)) : "" }),
  );

  // Forbrug logges på email; brugere uden forbrug vises også, så listen er komplet.
  const byEmail = new Map((usage.users || []).map((u) => [u.userId, u]));
  const names = new Map(users.map((u) => [u.email, u]));
  const emails = [...new Set([...byEmail.keys(), ...users.map((u) => u.email)])];
  emails.sort((a, b) => (byEmail.get(b)?.totalTokens ?? 0) - (byEmail.get(a)?.totalTokens ?? 0) || a.localeCompare(b));
  $("usage-users").replaceChildren(
    ...(emails.length
      ? emails.map((email) => {
          const u = byEmail.get(email);
          const user = names.get(email) || { email, displayName: null };
          return el(
            "tr",
            {},
            userCell(user),
            el("td", { className: "num", textContent: formatTokens(u?.totalTokens ?? 0) }),
            el("td", { className: "num", textContent: numberFormat.format(u?.apiCalls ?? 0) }),
            el("td", { className: "num", textContent: numberFormat.format(u?.toolCalls ?? 0) }),
            el("td", { className: "num", textContent: formatUsd(u?.estimatedCostUsd ?? 0) }),
          );
        })
      : [emptyRow(5, { icon: "chart", title: "Intet forbrug i perioden", text: "Når brugerne chatter med assistenten, ser du forbruget pr. bruger her." })]),
  );
}

$("usage-period").addEventListener("change", () => loadUsage().catch((err) => notify(err.message)));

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

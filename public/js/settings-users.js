// Brugere i organisationen, invitationer og platform admins lister over alle organisationer og alle brugere.

import { loadOrgContextOptions, openOrgContext } from "./settings-main.js";
import { $, api, connectorChips, copyToClipboard, el, emptyRow, skeletonRows, formatTokens, formatUsd, isPlatformAdmin, lastLoginCell, notify, orgQuery, PLAN_NAMES, ROLE_NAMES, run, state, statusEl, toggleActiveButton, userCell } from "./settings-common.js";
// =====================================================================
// Brugere i organisationen
// =====================================================================

export async function loadOrgUsers() {
  const orgId = state.contextOrgId;
  skeletonRows("org-users", 6);
  const { users } = await api(`/api/org/users?${orgQuery()}`);
  if (orgId !== state.contextOrgId) return;
  const admins = users.filter((u) => u.role === "org_admin").length;
  $("org-users-summary").textContent = `${users.length} ${users.length === 1 ? "bruger" : "brugere"}, heraf ${admins} org ${admins === 1 ? "admin" : "admins"}.`;

  // Org admin ser kun brugerne; invitation, roller, (de)aktivering og fjernelse er platform admins.
  const readOnly = !isPlatformAdmin();
  const rows = users.map((user) => {
    const isMe = user.email === state.me.email;
    const locked = readOnly || isMe || user.role === "platform_admin";
    const role = locked
      ? el("span", { className: user.role === "user" ? "badge" : "badge accent", textContent: ROLE_NAMES[user.role] || user.role })
      : el(
          "select",
          { ariaLabel: `Rolle for ${user.email}` },
          el("option", { value: "user", textContent: ROLE_NAMES.user, selected: user.role === "user" }),
          el("option", { value: "org_admin", textContent: ROLE_NAMES.org_admin, selected: user.role === "org_admin" }),
        );
    if (!locked) {
      role.addEventListener("change", () => {
        const previous = user.role;
        run(role, async () => {
          try {
            await api(`/api/org/users/${encodeURIComponent(user.id)}/role?${orgQuery()}`, { method: "PATCH", body: JSON.stringify({ role: role.value }) });
            notify(`${user.email} er nu ${ROLE_NAMES[role.value]}.`, "success");
            await loadOrgUsers();
          } catch (err) {
            role.value = previous;
            throw err;
          }
        });
      });
    }

    const remove = locked ? null : el("button", { type: "button", className: "danger small", textContent: "Fjern" });
    remove?.addEventListener("click", () => {
      if (!confirm(`Fjern ${user.email} fra organisationen? Brugeren mister adgangen med det samme og skal inviteres igen for at komme tilbage.`)) return;
      run(remove, async () => {
        await api(`/api/org/users/${encodeURIComponent(user.id)}?${orgQuery()}`, { method: "DELETE" });
        notify(`${user.email} er fjernet.`, "success");
        await loadOrgUsers();
      });
    });

    return el(
      "tr",
      {},
      userCell(user),
      el("td", {}, role),
      el("td", {}, statusEl(user.active)),
      lastLoginCell(user),
      el("td", {}, connectorChips(user.connectors, user, loadOrgUsers)),
      el("td", {}, readOnly ? null : el("div", { className: "row-actions" }, toggleActiveButton(user, loadOrgUsers), remove)),
    );
  });
  $("org-users").replaceChildren(...(rows.length ? rows : [
          emptyRow(6, {
            icon: "users",
            title: "Ingen brugere endnu",
            text: readOnly ? "Brugere, der inviteres til organisationen, vises her." : "Invitér din første kollega, så I kan arbejde i de samme projekter.",
            action: readOnly ? null : { label: "Invitér en bruger", onClick: () => $("invite").querySelector("input")?.focus() },
          }),
        ]));
}

$("invite").addEventListener("submit", (event) => {
  event.preventDefault();
  const f = event.target.elements;
  const email = f.email.value.trim();
  if (!email || !f.email.checkValidity()) {
    notify("Skriv en gyldig email.");
    f.email.focus();
    return;
  }
  run(event.submitter, async () => {
    const data = await api(`/api/org/invite?${orgQuery()}`, {
      method: "POST",
      body: JSON.stringify({ email, displayName: f.displayName.value.trim() || undefined, role: f.role.value }),
    });
    event.target.reset();
    await loadOrgUsers();
    const role = ROLE_NAMES[data.user.role] || data.user.role;
    const validity = "Gælder i 24 timer og kan bruges én gang.";
    const existingNote = data.existing ? "Brugeren fandtes allerede – der er lavet et nyt link. " : "";
    if (data.emailSent) {
      notify(`Invitation sendt til ${data.user.email}.`, "success");
      $("invite-for").textContent = `Invite-link til ${data.user.email} (${role}):`;
      $("invite-note").textContent = `${existingNote}Linket er også sendt på email. ${validity}`;
    } else {
      notify("Email-afsendelse er slået fra. Kopiér linket herunder og send det manuelt.");
      $("invite-for").textContent = `Send dette link manuelt til ${data.user.email} (${role}):`;
      $("invite-note").textContent = `${existingNote}${validity}`;
    }
    $("invite-link").value = data.link;
    $("copy-invite").textContent = "Kopiér";
    $("invite-result").hidden = false;
    $("invite-link").select();
  });
});
$("copy-invite").addEventListener("click", (event) => copyToClipboard($("invite-link"), event.currentTarget));

// =====================================================================
// Platform admin: alle organisationer, alle brugere, statistik
// =====================================================================

export async function loadOrganizations() {
  skeletonRows("orgs", 7);
  const [{ organizations }, usage] = await Promise.all([
    api("/api/admin/organizations"),
    api("/api/admin/usage/summary").then((data) => data.summary).catch((err) => { console.warn("Forbrugsoversigt kunne ikke hentes:", err); return null; }),
  ]);
  const active = organizations.filter((o) => o.active).length;
  const usageByOrg = new Map((usage?.organizations || []).map((u) => [u.orgId, u]));
  $("orgs-summary").textContent = `${organizations.length} ${organizations.length === 1 ? "organisation" : "organisationer"}, ${active} aktive.` +
    (usage ? ` Forbrug denne måned: ${formatTokens(usage.totalTokens)} tokens, ca. ${formatUsd(usage.estimatedCostUsd)}.` : "");
  const rows = organizations.map((org) => {
    const open = el("button", { type: "button", className: "link-button", textContent: org.name, title: "Skift til denne organisation" });
    open.addEventListener("click", () => openOrgContext(org.id));
    return el(
      "tr",
      {},
      el("td", {}, open, el("div", { className: "muted", textContent: org.slug })),
      el("td", {}, el("span", { className: "badge", textContent: PLAN_NAMES[org.plan] || org.plan })),
      el("td", { className: "num", textContent: String(org.userCount ?? 0) }),
      el("td", { className: "num", textContent: String(org.connectorCount ?? 0) }),
      el("td", { className: "num", textContent: usage ? formatTokens(usageByOrg.get(org.id)?.totalTokens ?? 0) : "–" }),
      el("td", { className: "num", textContent: usage ? formatUsd(usageByOrg.get(org.id)?.estimatedCostUsd ?? 0) : "–" }),
      el("td", {}, statusEl(org.active)),
    );
  });
  $("orgs").replaceChildren(...(rows.length ? rows : [emptyRow(7, { icon: "building", title: "Ingen organisationer endnu", text: "Opret den første organisation ovenfor." })]));
}

// Slug foreslås ud fra navnet, indtil admin selv retter i feltet.
const createOrg = $("create-org");
let slugEdited = false;
createOrg.elements.slug.addEventListener("input", () => (slugEdited = true));
createOrg.elements.name.addEventListener("input", () => {
  if (slugEdited) return;
  createOrg.elements.slug.value = createOrg.elements.name.value
    .toLowerCase()
    .replace(/æ/g, "ae").replace(/ø/g, "oe").replace(/å/g, "aa")
    .normalize("NFKD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
    .slice(0, 100);
});

createOrg.addEventListener("submit", (event) => {
  event.preventDefault();
  const f = createOrg.elements;
  if (!f.name.value.trim() || !f.slug.checkValidity() || !f.slug.value) {
    notify("Skriv et navn og en slug med små bogstaver, tal og bindestreger.");
    return;
  }
  run(event.submitter, async () => {
    const { organization } = await api("/api/admin/organizations", {
      method: "POST",
      body: JSON.stringify({ name: f.name.value.trim(), slug: f.slug.value.trim(), plan: f.plan.value }),
    });
    createOrg.reset();
    slugEdited = false;
    await loadOrgContextOptions(organization.id);
    openOrgContext(organization.id);
    notify(`${organization.name} er oprettet. Tilføj delte connectors under API & integrationer og invitér en administrator under Brugere.`, "success");
  });
});

export async function loadAllUsers() {
  skeletonRows("all-users", 7);
  const { users } = await api("/api/admin/users");
  const active = users.filter((u) => u.active).length;
  $("users-summary").textContent = `${users.length} ${users.length === 1 ? "bruger" : "brugere"}, ${active} aktive.`;
  $("all-users").replaceChildren(
    ...users.map((user) => {
      const isMe = user.email === state.me.email;
      const role = el(
        "select",
        { disabled: isMe, title: isMe ? "Du kan ikke ændre din egen rolle" : "", ariaLabel: `Rolle for ${user.email}` },
        ...Object.entries(ROLE_NAMES).map(([value, label]) => el("option", { value, textContent: label, selected: value === user.role })),
      );
      role.addEventListener("change", () => {
        const previous = user.role;
        run(role, async () => {
          try {
            await api(`/api/admin/users/${encodeURIComponent(user.id)}/role`, { method: "PUT", body: JSON.stringify({ role: role.value }) });
            notify(`${user.email} er nu ${ROLE_NAMES[role.value]}.`, "success");
            await loadAllUsers();
          } catch (err) {
            role.value = previous;
            throw err;
          }
        });
      });

      let orgCell = el("td", { className: "muted", textContent: "Ingen" });
      if (user.organization) {
        const open = el("button", { type: "button", className: "link-button", textContent: user.organization.name, title: "Skift til denne organisation" });
        open.addEventListener("click", () => openOrgContext(user.organization.id));
        orgCell = el("td", {}, open);
      }

      return el(
        "tr",
        {},
        userCell(user),
        orgCell,
        el("td", {}, role),
        el("td", {}, statusEl(user.active)),
        lastLoginCell(user),
        el("td", {}, connectorChips(user.connectors, user, loadAllUsers)),
        el("td", {}, el("div", { className: "row-actions" }, toggleActiveButton(user, loadAllUsers))),
      );
    }),
  );
}

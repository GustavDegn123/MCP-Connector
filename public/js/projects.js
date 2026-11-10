// Projekter-modulet: tællerkort og organisationens projekter fra /api/projects som pipeline (Leads, Igangværende, Afsluttet,
// Tabt) eller liste, og en detaljevisning pr. projekt (#projects/<id>) med kunde, projektinfo, tilbud, dokumenter, fakturaer,
// mails og aktivitet. Kildemærker (OS, D, N …) viser, hvor data kommer fra (UiHelpers.renderSourceIcon).
// navigation.js kalder initProjects(section) første gang modulet vises. ProjectUi bruges også af reports.js og actions.js.

const ProjectUi = (() => {
  const STATUS_NAMES = { ny: "Ny", tilbud_sendt: "Tilbud sendt", accepteret: "Accepteret", i_gang: "I gang", afsluttet: "Afsluttet", annulleret: "Tabt" };
  const GROUP_NAMES = { ny: "Ny", i_gang: "Igangværende", afsluttet: "Afsluttet", annulleret: "Tabt" };
  const QUOTE_STATUS_NAMES = { udkast: "Udkast", sendt: "Sendt", accepteret: "Accepteret", afvist: "Afvist" };
  const INVOICE_STATUS_NAMES = { paid: "Betalt", overdue: "Forfalden", sent: "Sendt", draft: "Kladde" };
  const SOURCE_NAMES = { dinero: "Dinero", economic: "e-conomic" };

  const amountFormat = new Intl.NumberFormat("da-DK", { maximumFractionDigits: 0 });
  const numberFormat = new Intl.NumberFormat("da-DK", { maximumFractionDigits: 2 });
  const dateFormat = new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short", year: "numeric" });

  const dkk = (value) => (typeof value === "number" ? `${amountFormat.format(value)} kr.` : "–");
  const number = (value, unit = "") => (typeof value === "number" ? `${numberFormat.format(value)}${unit}` : "–");
  // YYYY-MM-DD (deadline) som lokal dato; ISO-tidsstempler som de er.
  const date = (value) => (value ? dateFormat.format(new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T12:00:00` : value)).replace(/([a-zæøå])\./, "$1") : "–");
  const percent = (value) => (typeof value === "number" ? `${value > 0 ? "+" : ""}${numberFormat.format(value)} %` : "–");

  // Faktisk mod estimeret: over 10 % rød, op til 10 % gul, på eller under estimatet grøn; uden faktiske tal neutral.
  function deviationClass(pct) {
    if (typeof pct !== "number") return "";
    if (pct > 10) return "over";
    if (pct > 0) return "near";
    return "under";
  }

  return {
    STATUS_NAMES,
    GROUP_NAMES,
    statusName: (s) => STATUS_NAMES[s] || s || "",
    quoteStatusName: (s) => QUOTE_STATUS_NAMES[s] || s || "",
    invoiceStatusName: (s) => INVOICE_STATUS_NAMES[s] || s || "",
    sourceName: (s) => SOURCE_NAMES[s] || s || "",
    dkk,
    number,
    date,
    percent,
    deviationClass,
  };
})();

function initProjects(section) {
  const { el, icon, emptyState, renderSourceIcon, renderSourceTag, sourceInfo, projectSource } = UiHelpers;
  const { dkk, number, date, percent, deviationClass } = ProjectUi;

  function deviationBadge(pct) {
    const cls = deviationClass(pct);
    return cls ? el("span", `deviation ${cls}`, percent(pct)) : el("span", "", "–");
  }

  section.classList.add("module-projects");
  section.innerHTML = `
    <header class="topbar module-topbar">
      <button type="button" class="icon-button menu-button" data-nav-toggle aria-label="Vis menu" aria-controls="sidebar" aria-expanded="false">
        <i data-lucide="menu" aria-hidden="true"></i>
      </button>
      <h1 class="module-title">Projekter</h1>
    </header>
    <div class="module-scroll projects" id="projects-scroll"></div>`;
  const scroll = section.querySelector("#projects-scroll");

  // Farve pr. projektstatus (badges) og pr. kolonne (dot): blå leads, orange i gang, grøn afsluttet, grå tabt.
  const STATUS_TONES = { ny: "lead", tilbud_sendt: "active", accepteret: "done", i_gang: "active", afsluttet: "done", annulleret: "lost" };
  const statusPill = (status) => el("span", `status-pill tone-${STATUS_TONES[status] || "lead"}`, ProjectUi.statusName(status));

  // ---------- Oversigt: tællerkort og projekter som pipeline eller liste ----------

  // Kolonnerne svarer til API'ets statusgrupper; "ny" dækker ny, tilbud sendt og accepteret (alt før arbejdet starter).
  // Afsluttet og Tabt er historik: kun de nyeste tre, indtil man folder kolonnen ud.
  const BOARD = [
    { group: "ny", label: "Leads", tone: "lead", empty: "Ingen nye henvendelser.", limit: 20 },
    { group: "i_gang", label: "Igangværende", tone: "active", empty: "Ingen projekter i gang.", limit: 20 },
    { group: "afsluttet", label: "Afsluttet", tone: "done", empty: "Ingen afsluttede projekter endnu.", limit: 3, history: true },
    { group: "annulleret", label: "Tabt", tone: "lost", empty: "Ingen tabte projekter", limit: 3, history: true },
  ];
  const GROUP_TONES = Object.fromEntries(BOARD.map((def) => [def.group, def.tone]));
  const VIEW_KEY = "projects:view";
  const savedView = (() => {
    try {
      return localStorage.getItem(VIEW_KEY) === "list" ? "list" : "pipeline";
    } catch {
      return "pipeline";
    }
  })();
  const state = { projects: null, summary: null, error: null, search: "", expanded: new Set(), view: savedView };
  let listView = null;

  const matches = (p, term) => [p.title, p.address, p.customer?.name, p.type].some((v) => v?.toLowerCase().includes(term));
  // Afsluttede efter afslutningsdato, resten som API'et leverer dem (nyeste først).
  const completedFirst = (a, b) => (b.completedAt ?? b.createdAt).localeCompare(a.completedAt ?? a.createdAt);

  function newProject() {
    ChatApp.draftInChat("Opret et nyt projekt: ");
  }

  // Overskrift, søgning og visningsskift bygges én gang, så søgefeltet beholder fokus; kun tællerkort og indhold bygges om.
  function buildListView() {
    const head = el("div", "projects-head");
    const titles = el("div");
    titles.append(el("h2", "projects-title", "Projekter"), el("p", "projects-subtitle", "Leads, igangværende og afsluttede projekter med økonomi"));
    const create = el("button", "button");
    create.type = "button";
    create.title = "Åbner chatten med beskeden klar til at sende";
    create.append(icon("plus"), "Opret nyt projekt");
    create.addEventListener("click", newProject);
    head.append(titles, create);

    const summary = el("div", "project-stats");
    summary.setAttribute("aria-live", "polite");

    const toolbar = el("div", "projects-toolbar");
    const search = el("label", "projects-search");
    const input = el("input");
    input.type = "search";
    input.placeholder = "Søg i navn, adresse, kunde eller type";
    input.setAttribute("aria-label", "Søg i projekter");
    input.autocomplete = "off";
    input.value = state.search;
    input.addEventListener("input", () => {
      state.search = input.value.trim();
      renderBoard();
    });
    search.append(icon("search"), input);

    const toggle = el("div", "view-toggle");
    toggle.setAttribute("role", "group");
    toggle.setAttribute("aria-label", "Visning");
    const buttons = [
      ["pipeline", "kanban", "Pipeline"],
      ["list", "list", "Liste"],
    ].map(([view, iconName, label]) => {
      const button = el("button", "view-toggle-button");
      button.type = "button";
      button.dataset.view = view;
      button.append(icon(iconName), label);
      button.addEventListener("click", () => {
        state.view = view;
        try {
          localStorage.setItem(VIEW_KEY, view);
        } catch {
          // Uden storage huskes valget bare ikke.
        }
        syncToggle();
        renderBoard();
      });
      return button;
    });
    const syncToggle = () => buttons.forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.view === state.view)));
    syncToggle();
    toggle.append(...buttons);
    toolbar.append(search, toggle);

    const board = el("div", "project-board");
    listView = { root: [head, summary, toolbar, board], summary, board };
  }

  // ----- Tællerkort -----

  function summaryCard(label, value, note, tone = "") {
    const card = el("div", `project-stat fade-in${tone ? ` tone-${tone}` : ""}`);
    card.append(el("p", "project-stat-label", label), el("p", "project-stat-value", value), el("p", "project-stat-note", note));
    return card;
  }

  function skeletonCard(className) {
    const card = el("div", `${className} skeleton-card`);
    card.setAttribute("aria-hidden", "true");
    card.append(el("span", "skeleton skeleton-line short"), el("span", "skeleton skeleton-line tall"), el("span", "skeleton skeleton-line"));
    return card;
  }

  // Samme tal som API'ets summary; bruges, hvis serveren er ældre end feltet (fx en dev-server, der ikke er genstartet).
  function summarize(projects) {
    const sum = (list, value) => list.reduce((total, p) => total + (value(p) ?? 0), 0);
    return {
      leads: projects.filter((p) => p.statusGroup === "ny").length,
      active: projects.filter((p) => p.statusGroup === "i_gang").length,
      estimatedTotal: sum(projects.filter((p) => p.statusGroup !== "annulleret"), (p) => p.quote?.amount),
      invoicedTotal: sum(projects, (p) => p.invoicing?.invoiced),
      outstandingTotal: sum(projects, (p) => p.invoicing?.outstanding),
    };
  }

  function renderSummary() {
    const s = state.summary;
    if (state.error) {
      listView.summary.removeAttribute("aria-busy");
      return listView.summary.replaceChildren();
    }
    if (!s) {
      listView.summary.setAttribute("aria-busy", "true");
      return listView.summary.replaceChildren(...[1, 2, 3, 4].map(() => skeletonCard("project-stat")));
    }
    listView.summary.removeAttribute("aria-busy");
    listView.summary.replaceChildren(
      summaryCard("Aktive projekter", String(s.active), "I gang lige nu", "lead"),
      summaryCard("Leads", String(s.leads), "Nye, med tilbud sendt eller accepteret", "active"),
      summaryCard("Estimeret værdi", dkk(s.estimatedTotal), "Tilbud ekskl. moms, uden tabte"),
      summaryCard("Faktureret", dkk(s.invoicedTotal), s.outstandingTotal ? `Inkl. moms · ${dkk(s.outstandingTotal)} udestående` : "Inkl. moms · intet udestående", "done"),
    );
  }

  // ----- Projektkort -----

  // Datoen i kortets bundlinje: afslutning, deadline eller oprettelse; teksten i tooltippet siger hvilken.
  function cardDate(p) {
    if (p.statusGroup === "afsluttet" && p.completedAt) return ["Afsluttet", p.completedAt];
    if (p.statusGroup === "i_gang" && p.deadline) return ["Deadline", p.deadline];
    return ["Oprettet", p.createdAt];
  }

  // Projekttypen gemmes med små bogstaver (statistikken grupperer på den); vises med stort forbogstav.
  const typeName = (type) => (type ? type.charAt(0).toUpperCase() + type.slice(1) : null);

  // Afsluttede viser det fakturerede, ellers tilbudsprisen.
  const cardAmount = (p) => (p.statusGroup === "afsluttet" && p.invoicing ? p.invoicing.invoiced : p.quote?.amount);

  function customerLine(p, className) {
    const line = el("p", className);
    line.append(renderSourceIcon(projectSource(p)), el("span", "", p.customer?.name || "Ingen kunde"));
    line.title = `Fra ${sourceInfo(projectSource(p)).title}`;
    return line;
  }

  function projectCard(p, index) {
    const item = el("li", "project-card fade-in");
    // Kortene toner ind efter hinanden, men højst et halvt sekund i alt.
    item.style.setProperty("--delay", `${Math.min(index, 10) * 40}ms`);
    const link = el("a", "project-card-link");
    link.href = `#projects/${p.id}`;
    const top = el("div", "project-card-top");
    top.append(el("span", "project-card-title", p.title), statusPill(p.status));
    const meta = [p.squareMeters ? number(p.squareMeters, " m²") : null, typeName(p.type)].filter(Boolean).join(" · ");
    const [dateLabel, dateValue] = cardDate(p);
    const foot = el("div", "project-card-foot");
    const amount = cardAmount(p);
    const when = el("span", "project-card-date", date(dateValue));
    when.title = `${dateLabel} ${date(dateValue)}`;
    foot.append(el("span", "project-card-amount", typeof amount === "number" ? dkk(amount) : "Ingen pris"), when);
    link.append(top, customerLine(p, "project-card-customer"), el("p", "project-card-meta", meta || `Oprettet ${date(p.createdAt)}`), foot);
    if (p.invoicing?.overdue > 0) {
      link.append(el("p", "project-card-alert", `${dkk(p.invoicing.overdue)} forfaldent`));
    }
    item.append(link);
    return item;
  }

  // ----- Kolonner -----

  function column(def, projects) {
    const col = el("section", `project-column tone-${def.tone}`);
    const headingId = `project-column-${def.group}`;
    col.setAttribute("aria-labelledby", headingId);
    const head = el("header", "project-column-head");
    const title = el("h3", "", def.label);
    title.id = headingId;
    head.append(el("span", "tone-dot"), title, el("span", "project-column-count", projects ? String(projects.length) : ""));
    col.append(head);

    if (!projects) {
      const list = el("div", "project-cards");
      list.append(...[1, 2, 3].map(() => skeletonCard("project-card")));
      col.append(list);
      return col;
    }
    if (!projects.length) {
      col.append(el("p", "project-column-empty", state.search ? "Ingen matcher søgningen." : def.empty));
      return col;
    }
    const showAll = state.expanded.has(def.group);
    const visible = showAll ? projects : projects.slice(0, def.limit);
    // Udfoldet scroller kolonnen selv, så den ikke bliver længere end de andre.
    const list = el("ul", showAll ? "project-cards expanded" : "project-cards");
    list.append(...visible.map((p, i) => projectCard(p, i)));
    const toggleExpanded = () => {
      if (showAll) state.expanded.delete(def.group);
      else state.expanded.add(def.group);
      renderBoard();
    };
    const hidden = projects.length - visible.length;
    if (hidden > 0 && def.history) {
      // Historikken: "+X mere" som et nedtonet kort sidst i kolonnen.
      const more = el("li", "project-card more-card");
      const button = el("button", "project-card-link", `+${hidden} mere`);
      button.type = "button";
      button.setAttribute("aria-expanded", "false");
      button.addEventListener("click", toggleExpanded);
      more.append(button);
      list.append(more);
    }
    col.append(list);
    if ((hidden > 0 && !def.history) || (showAll && projects.length > def.limit)) {
      const more = el("button", "project-column-more", showAll ? "Vis færre" : `Vis alle (${projects.length})`);
      more.setAttribute("aria-expanded", String(showAll));
      more.type = "button";
      more.addEventListener("click", toggleExpanded);
      col.append(more);
    }
    return col;
  }

  // ----- Liste -----

  function listTable(projects) {
    if (!projects.length) return el("p", "project-column-empty", "Ingen matcher søgningen.");
    const wrap = el("div", "project-table-wrap");
    const table = el("table", "project-table");
    const headRow = el("tr");
    [["Projekt"], ["Kunde"], ["Status"], ["Type"], ["Estimeret", 1], ["Faktureret", 1], ["Oprettet", 1]].forEach(([label, numeric]) => headRow.append(el("th", numeric ? "num" : "", label)));
    const thead = el("thead");
    thead.append(headRow);
    const tbody = el("tbody");
    for (const p of projects) {
      const tr = el("tr");
      const name = el("td", "title-cell");
      const link = el("a", "", p.title);
      link.href = `#projects/${p.id}`;
      name.append(link);
      const customer = el("td");
      customer.append(customerLine(p, "project-table-customer"));
      const status = el("td");
      status.append(statusPill(p.status));
      tr.append(name, customer, status, el("td", "", typeName(p.type) || "–"), el("td", "num", p.quote ? dkk(p.quote.amount) : "–"), el("td", "num", p.invoicing ? dkk(p.invoicing.invoiced) : "–"), el("td", "num", date(p.createdAt)));
      // Hele rækken kan klikkes; linket i første celle er det, tastatur og skærmlæsere bruger.
      tr.addEventListener("click", (event) => {
        if (!event.target.closest("a")) window.location.hash = `#projects/${p.id}`;
      });
      tbody.append(tr);
    }
    table.append(thead, tbody);
    wrap.append(table);
    return wrap;
  }

  function renderBoard() {
    const board = listView.board;
    board.classList.remove("is-empty", "is-list");
    if (state.error) {
      board.classList.add("is-empty");
      board.replaceChildren(emptyState({ icon: "triangle-alert", title: "Projekterne kunne ikke hentes", text: state.error, action: { label: "Prøv igen", icon: "rotate-cw", onClick: loadProjects } }));
      return renderIcons();
    }
    if (!state.projects) {
      board.setAttribute("aria-busy", "true");
      return board.replaceChildren(...BOARD.map((def) => column(def, null)));
    }
    board.removeAttribute("aria-busy");
    if (!state.projects.length) {
      board.classList.add("is-empty");
      board.replaceChildren(
        emptyState({
          icon: "folder-plus",
          title: "Ingen projekter endnu",
          text: "Opret dit første projekt, eller importér dine historiske projekter fra Excel, så tilbud kan bygge på jeres egne priser.",
          action: { label: "Opret dit første projekt", icon: "plus", onClick: newProject },
        }),
      );
      return renderIcons();
    }
    const term = state.search.toLowerCase();
    const visible = term ? state.projects.filter((p) => matches(p, term)) : state.projects;
    if (state.view === "list") {
      board.classList.add("is-list");
      board.replaceChildren(listTable(visible));
      return renderIcons();
    }
    board.replaceChildren(
      ...BOARD.map((def) => {
        const projects = visible.filter((p) => p.statusGroup === def.group);
        if (def.group === "afsluttet") projects.sort(completedFirst);
        return column(def, projects);
      }),
    );
    renderIcons();
  }

  async function loadProjects() {
    try {
      const res = await fetch("/api/projects");
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Projekterne kunne ikke hentes (${res.status}).`);
      state.projects = data.projects;
      state.summary = data.summary ?? summarize(data.projects ?? []);
      state.error = null;
    } catch (err) {
      console.warn("Projekter kunne ikke hentes:", err);
      state.error = err.message || "Projekterne kunne ikke hentes.";
    }
    if (currentId() === null) {
      renderSummary();
      renderBoard();
    }
  }

  function renderList() {
    if (!listView) buildListView();
    scroll.replaceChildren(...listView.root);
    renderSummary();
    renderBoard();
    renderIcons();
  }

  // ---------- Detaljevisning ----------

  const timeFormat = new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
  const clockFormat = new Intl.DateTimeFormat("da-DK", { hour: "2-digit", minute: "2-digit" });
  // Tidsstempler med klokkeslæt ("20. okt 2026 kl. 14.05"); rene datoer som date().
  const dateTime = (value) =>
    !value ? "–" : /^\d{4}-\d{2}-\d{2}$/.test(value) ? date(value) : timeFormat.format(new Date(value)).replace(/([a-zæøå])\./, "$1").replace(", ", " kl. ");
  const SOURCE_TEXT = { manual: "Oprettet manuelt", inbox: "Oprettet fra en henvendelse i indbakken", import: "Importeret fra historiske projekter" };
  const INVOICE_TONES = { paid: "done", overdue: "danger", sent: "active", draft: "lost" };
  const SYSTEM_NAMES = { ordrestyring: "Ordrestyring", minuba: "Minuba", dinero: "Dinero", economic: "e-conomic" };

  function backLink() {
    const back = el("a", "detail-back");
    back.href = "#projects";
    back.append(icon("arrow-left"), "Projekter");
    return back;
  }

  // Kort med overskrift, evt. noget i højre side af overskriften (kildemærke, status) og indhold.
  function card(title, aside, ...children) {
    const node = el("section", "detail-card");
    const head = el("header", "detail-card-head");
    head.append(el("h3", "detail-card-title", title));
    if (aside) head.append(...[aside].flat().filter(Boolean));
    node.append(head, ...children.filter(Boolean));
    return node;
  }

  // Label venstre, værdi højre; tomme værdier udelades. href gør værdien til et link (mail, telefon).
  function infoRow(label, value, href) {
    if (value === null || value === undefined || value === "" || value === "–") return null;
    const row = el("div", "kv-row");
    const valueNode = href ? el("a", "kv-value link", value) : el("span", "kv-value", value);
    if (href) valueNode.href = href;
    row.append(el("span", "kv-label", label), valueNode);
    return row;
  }

  function infoCard(title, aside, rows, emptyText) {
    const filled = rows.filter(Boolean);
    const list = el("div", "kv-list");
    list.append(...(filled.length ? filled : [el("p", "detail-muted", emptyText)]));
    return card(title, aside, list);
  }

  function stat(label, value, note, className = "") {
    const node = el("div", `detail-stat ${className}`.trim());
    node.append(el("span", "detail-stat-label", label), el("span", "detail-stat-value", value));
    if (note) node.append(el("span", "detail-stat-note", note));
    return node;
  }

  function economyStrip(project) {
    const strip = el("div", "detail-stats");
    const invoicing = project.invoicing;
    strip.append(
      stat("Tilbudspris", project.quote ? dkk(project.quote.amount) : "–", "Ekskl. moms"),
      stat("Faktureret", invoicing ? dkk(invoicing.invoiced) : "–", invoicing ? `${invoicing.invoiceCount} ${invoicing.invoiceCount === 1 ? "faktura" : "fakturaer"} · inkl. moms` : "Ingen fakturaer", invoicing ? "tone-done" : ""),
      stat("Udestående", invoicing ? dkk(invoicing.outstanding) : "–", invoicing?.overdue ? `${dkk(invoicing.overdue)} forfaldent` : "Inkl. moms", invoicing?.overdue ? "danger" : ""),
    );
    const deviation = project.actuals?.deviationPct;
    const cls = deviationClass(deviation);
    strip.append(stat("Faktisk afvigelse", project.actuals ? percent(deviation) : "–", project.actuals ? `Kostpris ${dkk(project.actuals.actualCost)}` : "Ingen faktiske tal", cls ? `deviation-${cls}` : ""));
    return strip;
  }

  function pdfButton(quote, label = "Generér PDF") {
    const link = el("a", "button secondary small");
    link.href = `/api/quotes/${encodeURIComponent(quote.id)}/pdf`;
    link.setAttribute("download", "");
    link.append(icon("file-down"), label);
    return link;
  }

  // ----- Tilbud -----

  function acceptTag(quote) {
    if (quote.status === "accepteret") return el("span", "state-tag tone-done", `✓ Accepteret${quote.acceptedAt ? ` ${date(quote.acceptedAt)}` : ""}`);
    if (quote.status === "afvist") return el("span", "state-tag tone-danger", "Afvist");
    if (quote.status === "udkast") return el("span", "state-tag tone-lost", "Udkast");
    return el("span", "state-tag tone-active", "Afventer");
  }

  // Linjerne som Linje | Enhed | Antal | Pris: timer, når linjen er timebaseret, ellers én samlet post.
  function quoteTable(quote) {
    const withActuals = Boolean(quote.actuals);
    const wrap = el("div", "detail-table-wrap");
    if (!quote.items.length) {
      wrap.append(el("p", "detail-muted table-empty", "Tilbuddet har ingen linjeposter."));
      return wrap;
    }
    const table = el("table", "detail-table");
    const headRow = el("tr");
    [["Linje"], ["Enhed"], ["Antal", 1], ["Pris", 1], ...(withActuals ? [["Faktisk", 1], ["Afvigelse", 1]] : [])].forEach(([label, numeric]) => headRow.append(el("th", numeric ? "num" : "", label)));
    const thead = el("thead");
    thead.append(headRow);
    const tbody = el("tbody");
    for (const item of quote.items) {
      const hours = item.estimatedHours > 0;
      const tr = el("tr");
      const title = el("td", "title-cell", item.description);
      if (item.trade) title.append(el("span", "cell-sub", item.trade));
      tr.append(title, el("td", "", hours ? "timer" : "stk"), el("td", "num", hours ? number(item.estimatedHours) : "1"), el("td", "num", dkk(item.estimatedCost)));
      if (withActuals) {
        const deviation = el("td", "num");
        deviation.append(deviationBadge(item.deviationPct));
        tr.append(el("td", "num", item.actualCost === null ? "–" : dkk(item.actualCost)), deviation);
      }
      tbody.append(tr);
    }
    table.append(thead, tbody);
    wrap.append(table);
    return wrap;
  }

  function quoteSection(project) {
    if (!project.quotes.length) {
      return card(
        "Tilbud",
        null,
        emptyState({
          compact: true,
          icon: "file-text",
          title: "Ingen tilbud endnu",
          text: "Lad assistenten beregne et tilbud ud fra projektets oplysninger og jeres priser.",
          action: { label: "Lav et tilbud i chatten", icon: "message-square", onClick: () => ChatApp.draftInChat(`Lav et tilbud til projektet "${project.title}", projekt-id ${project.id}. `) },
        }),
      );
    }
    const quote = project.quotes.find((q) => q.isRepresentative) ?? project.quotes[0];
    const aside = el("div", "detail-card-aside");
    aside.append(el("span", "detail-card-note", `v${quote.version}`), acceptTag(quote), pdfButton(quote, "PDF"));

    const total = el("div", "quote-total");
    const basis = el("span", "quote-basis", `${number(quote.totals.estimatedHours)} timer · materialer ${dkk(quote.totals.materials)}`);
    const sum = el("div", "quote-sum");
    sum.append(el("span", "", "I alt ekskl. moms"), el("strong", "", dkk(quote.amount)));
    total.append(basis, sum);
    if (quote.actuals) total.append(el("span", "quote-basis", `Faktiske tal for ${quote.actuals.basedOnItems} af ${quote.items.length} linjer`));

    const older = project.quotes.filter((q) => q !== quote);
    let versions = null;
    if (older.length) {
      versions = el("div", "quote-versions");
      versions.append(el("p", "kv-label", "Andre versioner"));
      for (const q of older) {
        const row = el("div", "quote-version");
        const pdf = el("a", "link", "PDF");
        pdf.href = `/api/quotes/${encodeURIComponent(q.id)}/pdf`;
        pdf.setAttribute("download", "");
        row.append(el("span", "", `Tilbud v${q.version} · ${ProjectUi.quoteStatusName(q.status)} · ${dateTime(q.acceptedAt ?? q.sentAt ?? q.createdAt)}`), el("span", "num", dkk(q.amount)), pdf);
        versions.append(row);
      }
    }
    const node = card("Tilbud", aside, quoteTable(quote), total, quote.notes ? el("p", "quote-notes", quote.notes) : null, versions);
    node.classList.add("span-2");
    return node;
  }

  // ----- Dokumenter: uploadede bilag og tilbuddenes PDF'er -----

  const DOC_ICONS = { image: "image", pdf: "file-text", word: "file-type", excel: "file-spreadsheet" };

  function docRow({ iconName, name, meta, href, download, onOpen, onDelete }) {
    const row = el("li", "doc-row");
    const open = el(onOpen ? "button" : "a", "doc-row-open");
    if (onOpen) {
      open.type = "button";
      open.addEventListener("click", onOpen);
    } else {
      open.href = href;
      if (download) open.setAttribute("download", "");
    }
    const tile = el("span", "doc-row-icon");
    tile.append(icon(iconName));
    const text = el("span", "doc-row-text");
    text.append(el("span", "doc-row-name", name), el("span", "doc-row-meta", meta));
    open.append(tile, text);
    row.append(open);
    if (onDelete) {
      const del = el("button", "icon-button doc-row-delete");
      del.type = "button";
      del.title = "Slet dokument";
      del.setAttribute("aria-label", `Slet ${name}`);
      del.append(icon("trash-2"));
      del.addEventListener("click", () => onDelete(del));
      row.append(del);
    }
    return row;
  }

  function documentsSection(project) {
    const tabs = el("div", "doc-tabs");
    tabs.setAttribute("role", "tablist");
    const list = el("ul", "doc-rows");
    const body = el("div", "detail-documents");
    let docs = null;
    let error = null;
    let tab = "all";

    const quoteDocs = project.quotes.map((q) => ({
      kind: "quote",
      iconName: "file-text",
      name: `Tilbud v${q.version}.pdf`,
      meta: `NAVAI · ${ProjectUi.quoteStatusName(q.status)} · ${date(q.sentAt ?? q.createdAt)}`,
      href: `/api/quotes/${encodeURIComponent(q.id)}/pdf`,
      download: true,
    }));
    const uploaded = () =>
      (docs || []).map((doc) => ({
        kind: "attachment",
        iconName: DOC_ICONS[doc.kind] || "file",
        name: doc.fileName,
        meta: `NAVAI · ${DocumentUi.formatSize(doc.fileSize)} · ${date(doc.createdAt)}`,
        href: DocumentUi.fileUrl(doc),
        onOpen: doc.previewUrl ? () => DocumentUi.openPreview(doc) : null,
        onDelete: async (button) => {
          if (!window.confirm(`Slet "${doc.fileName}"? Det kan ikke fortrydes.`)) return;
          button.disabled = true;
          try {
            await DocumentUi.remove(doc.id);
            docs = docs.filter((d) => d.id !== doc.id);
            render();
          } catch (err) {
            button.disabled = false;
            window.alert(err.message);
          }
        },
      }));

    const TABS = [
      ["all", "Alle"],
      ["attachment", "Bilag"],
      ["quote", "Tilbud"],
    ];
    const tabButtons = TABS.map(([key, label]) => {
      const button = el("button", "doc-tab", label);
      button.type = "button";
      button.setAttribute("role", "tab");
      button.addEventListener("click", () => {
        tab = key;
        render();
      });
      return button;
    });
    tabs.append(...tabButtons);

    function render() {
      const all = [...uploaded(), ...quoteDocs];
      tabButtons.forEach((b, i) => {
        const [key] = TABS[i];
        const count = key === "all" ? all.length : all.filter((d) => d.kind === key).length;
        b.setAttribute("aria-selected", String(key === tab));
        b.textContent = `${TABS[i][1]}${docs ? ` ${count}` : ""}`;
      });
      if (error) return list.replaceChildren(el("li", "detail-muted", error));
      if (!docs && tab !== "quote") return list.replaceChildren(...UiHelpers.skeletons(2, "li"));
      const shown = tab === "all" ? all : all.filter((d) => d.kind === tab);
      if (!shown.length) {
        return list.replaceChildren(el("li", "doc-rows-empty", tab === "quote" ? "Ingen tilbud endnu." : "Ingen bilag endnu. Træk filer herunder for at tilføje dem."));
      }
      list.replaceChildren(...shown.map(docRow));
      renderIcons();
    }

    const zone = DocumentUi.uploadZone({
      projectId: project.id,
      compact: true,
      onUploaded: (doc) => {
        docs = [doc, ...(docs || [])];
        render();
      },
    });
    body.append(tabs, list, zone.element);
    render();
    DocumentUi.list(`?projectId=${encodeURIComponent(project.id)}`)
      .then((loaded) => {
        docs = loaded;
        render();
      })
      .catch((err) => {
        console.warn("Projektets dokumenter kunne ikke hentes:", err);
        error = err.message || "Dokumenterne kunne ikke hentes.";
        render();
      });
    return card("Dokumenter", null, body);
  }

  // ----- Fakturaer -----

  function invoiceRow(invoice) {
    const row = el("li", "invoice-row");
    const main = el("div", "invoice-row-main");
    const meta = [ProjectUi.sourceName(invoice.source), date(invoice.invoiceDate), invoice.paidDate ? `betalt ${date(invoice.paidDate)}` : invoice.dueDate ? `forfald ${date(invoice.dueDate)}` : null].filter((v) => v && v !== "–").join(" · ");
    main.append(el("span", "invoice-row-number", invoice.number ? `Faktura ${invoice.number}` : "Faktura uden nr."), el("span", "invoice-row-meta", meta));
    const side = el("div", "invoice-row-side");
    const amount = invoice.currency && invoice.currency !== "DKK" ? `${number(invoice.amount)} ${invoice.currency}` : dkk(invoice.amount);
    const label = invoice.status === "paid" ? "Betalt" : invoice.status === "draft" ? "Kladde" : invoice.status === "overdue" ? "Forfalden" : "Udestående";
    side.append(el("span", "invoice-row-amount", amount), el("span", `status-pill tone-${INVOICE_TONES[invoice.status] || "lost"}`, label));
    row.append(main, side);
    return row;
  }

  function invoicesSection(project) {
    const sources = [...new Set(project.invoices.map((i) => i.source).filter(Boolean))];
    const aside = sources.length ? sources.map((s) => renderSourceTag(s)) : renderSourceTag("dinero");
    if (project.invoices.length) {
      const list = el("ul", "invoice-rows");
      list.append(...project.invoices.map(invoiceRow));
      return card("Fakturaer", aside, list, el("p", "detail-hint", "Beløb inkl. moms"));
    }
    const empty = el("div", "detail-empty");
    empty.append(el("p", "detail-muted", "Ingen fakturaer koblet endnu. Kobl en faktura fra Dinero eller e-conomic, så projektets økonomi bliver komplet."));
    const button = el("button", "button secondary small", "Kobl faktura i chatten");
    button.type = "button";
    button.addEventListener("click", () => ChatApp.draftInChat(`Find og kobl fakturaen til projektet "${project.title}", projekt-id ${project.id}. `));
    empty.append(button);
    return card("Fakturaer", aside, empty);
  }

  // ----- Noter og mails -----

  // Noter er fritekst: én linje pr. afsnit, og ISO-datoer/-tidsstempler i teksten vises som danske datoer.
  function notesSection(project) {
    const box = el("div", "notes-body");
    const ISO = /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/g;
    for (const line of project.notes.split(/\n+/).map((l) => l.trim()).filter(Boolean)) {
      box.append(el("p", "note-line", line.replace(ISO, (match) => (Number.isNaN(new Date(match).getTime()) ? match : dateTime(match.length === 10 ? match : new Date(match).toISOString())))));
    }
    const node = card("Noter", null, box);
    node.classList.add("span-2");
    return node;
  }

  // Mails om projektet (InboxUi i mail-ui.js): henvendelsen, det blev oprettet fra, og kundesvar på dets tilbud.
  function mailsSection(project) {
    const list = el("div");
    const count = el("span", "detail-count");
    count.hidden = true;
    const node = card("Mails", [count, renderSourceTag("outlook", "Indbakke")], list);
    node.classList.add("span-2");
    let items = null;
    const render = () => {
      count.hidden = !items?.length;
      if (items) count.textContent = String(items.length);
      if (!items) {
        const skeleton = el("ul", "skeleton-list");
        skeleton.append(...UiHelpers.skeletons(2, "li"));
        return list.replaceChildren(skeleton);
      }
      if (!items.length) return list.replaceChildren(el("p", "detail-muted", "Ingen mails er koblet til projektet. Projekter, der er oprettet fra en henvendelse, viser mailen her sammen med kundens svar."));
      const ul = el("ul", "mail-list");
      ul.append(
        ...items.map((item) =>
          InboxUi.row(item, {
            showProject: false,
            onChanged: (updated) => {
              items = items.map((i) => (i.id === updated.id ? updated : i));
              render();
            },
          }),
        ),
      );
      list.replaceChildren(ul);
      renderIcons();
    };
    render();
    InboxUi.listForProject(project.id)
      .then((loaded) => {
        items = loaded;
        render();
      })
      .catch((err) => {
        console.warn("Projektets mails kunne ikke hentes:", err);
        list.replaceChildren(el("p", "detail-muted", err.message || "Mailene kunne ikke hentes."));
      });
    return node;
  }

  // ----- Aktivitet -----

  // Blå: NAVAI's handlinger; grøn: bekræftelser udefra (accept, betaling); orange: økonomi. source er kilden i tidslinjen.
  const TIMELINE = {
    created: { tone: "navai", source: (e) => (e.source === "inbox" ? ["outlook", "Indbakke"] : ["navai", "NAVAI"]), text: (e) => SOURCE_TEXT[e.source] || "Projektet blev oprettet" },
    quote_created: { tone: "navai", source: () => ["navai", "NAVAI"], text: (e) => `Tilbud v${e.quoteVersion} oprettet` },
    quote_sent: { tone: "navai", source: () => ["navai", "NAVAI"], text: (e) => `Tilbud v${e.quoteVersion} sendt til kunden` },
    quote_accepted: { tone: "external", source: () => ["outlook", "Kunden"], text: (e) => `Tilbud v${e.quoteVersion} accepteret` },
    followup: { tone: "navai", source: () => ["navai", "NAVAI"], text: (e) => `Opfølgning nr. ${e.followupNumber} sendt${e.quoteVersion ? ` på tilbud v${e.quoteVersion}` : ""}` },
    invoice: { tone: "economy", source: (e) => [e.system || "dinero", SYSTEM_NAMES[e.system] || "Regnskab"], text: (e) => `Faktura ${e.invoiceNumber || "uden nr."} udstedt${typeof e.amount === "number" ? ` (${dkk(e.amount)})` : ""}` },
    invoice_paid: { tone: "external", source: (e) => [e.system || "dinero", SYSTEM_NAMES[e.system] || "Regnskab"], text: (e) => `Faktura ${e.invoiceNumber || "uden nr."} betalt` },
    completed: { tone: "external", source: () => ["navai", "NAVAI"], text: () => "Projektet blev afsluttet" },
    external_case: { tone: "navai", source: (e) => [e.system, SYSTEM_NAMES[e.system] || e.system], text: (e) => `Sag #${e.caseNumber || "–"} oprettet i ${SYSTEM_NAMES[e.system] || e.system}` },
  };

  function timelineSection(project, loadedAt) {
    const list = el("ol", "timeline");
    for (const event of project.timeline || []) {
      const def = TIMELINE[event.kind];
      if (!def) continue;
      const [sourceKey, sourceLabel] = def.source(event);
      const item = el("li", `timeline-item tone-${def.tone}`);
      const body = el("div", "timeline-body");
      const meta = el("p", "timeline-meta");
      const time = el("time", "", dateTime(event.at));
      time.dateTime = event.at;
      meta.append(time, el("span", "", "·"), renderSourceIcon(sourceKey), el("span", "", sourceLabel));
      body.append(el("p", "timeline-text", def.text(event)), meta);
      item.append(el("span", "timeline-dot"), body);
      list.append(item);
    }
    // Systemerne, sagens data kommer fra; tidspunktet er, hvornår siden hentede dem.
    const systems = [...new Set([project.externalRef?.system, ...project.invoices.map((i) => i.source)].filter(Boolean))].map((s) => SYSTEM_NAMES[s] || s);
    const sync = el("p", "sync-bar");
    const when = clockFormat.format(loadedAt).replace(":", ".");
    sync.append(systems.length ? `✓ Synkroniseret med ${systems.join(" og ")} · Sidst opdateret kl. ${when}` : `Data fra NAVAI · Sidst opdateret kl. ${when}`);
    const node = card("Aktivitet", null, list.children.length ? list : el("p", "detail-muted", "Ingen historik endnu."), sync);
    node.classList.add("span-2");
    return node;
  }

  // ----- Siden -----

  function renderDetail(project) {
    const loadedAt = new Date();
    const source = projectSource(project);
    const head = el("header", "detail-head");
    const titles = el("div", "detail-titles");
    const meta = el("div", "detail-meta");
    meta.append(statusPill(project.status));
    if (project.customer) meta.append(el("span", "", project.customer.name));
    meta.append(el("span", "", `Oprettet ${date(project.createdAt)}`));
    titles.append(el("h1", "detail-title", project.title), meta);

    const actions = el("div", "project-actions");
    const chat = el("button", "button secondary");
    chat.type = "button";
    chat.append(icon("message-square"), "Chat");
    chat.addEventListener("click", () =>
      ChatApp.draftInChat(`Jeg vil arbejde videre med projektet "${project.title}"${project.address ? ` (${project.address})` : ""}, projekt-id ${project.id}. `),
    );
    const edit = el("button", "button");
    edit.type = "button";
    edit.title = "Åbner chatten, hvor du kan beskrive ændringen";
    edit.append(icon("pencil"), "Rediger");
    edit.addEventListener("click", () => ChatApp.draftInChat(`Ret projektet "${project.title}", projekt-id ${project.id}: `));
    actions.append(chat, edit);
    head.append(titles, actions);

    const customer = project.customer;
    const ref = project.externalRef;
    const customerCard = infoCard(
      "Kunde",
      renderSourceTag(source),
      customer
        ? [
            infoRow("Firma", customer.name),
            infoRow("Kontakt", customer.contactPerson),
            infoRow("E-mail", customer.email, customer.email ? `mailto:${customer.email}` : null),
            infoRow("Telefon", customer.phone, customer.phone ? `tel:${customer.phone.replace(/\s+/g, "")}` : null),
            infoRow("CVR", customer.cvr),
            infoRow("Adresse", customer.address),
          ]
        : [],
      "Projektet har ingen kunde tilknyttet.",
    );
    const projectCard = infoCard(
      "Projektinfo",
      // Mærket viser forkortelsen: "OS Sag #2026-010".
      ref ? renderSourceTag(ref.system, `Sag #${ref.caseNumber ?? ref.caseId}`) : renderSourceTag("navai"),
      [
        infoRow("Type", typeName(project.type)),
        infoRow("Adresse", project.address),
        infoRow("Areal", project.squareMeters ? number(project.squareMeters, " m²") : null),
        infoRow("Oprettet", date(project.createdAt)),
        infoRow("Forventet slut", project.deadline ? date(project.deadline) : null),
        infoRow("Afsluttet", project.completedAt ? date(project.completedAt) : null),
      ],
      "Ingen projektoplysninger.",
    );

    const grid = el("div", "detail-grid");
    grid.append(customerCard, projectCard, quoteSection(project), documentsSection(project), invoicesSection(project), mailsSection(project));
    if (project.notes) grid.append(notesSection(project));
    grid.append(timelineSection(project, loadedAt));

    const page = el("div", "project-detail fade-in");
    page.append(backLink(), head, economyStrip(project), grid);
    scroll.replaceChildren(page);
    renderIcons();
  }

  // Skelet i detaljevisningens form, mens projektet hentes.
  function renderDetailSkeleton() {
    const bar = (cls) => el("span", `skeleton ${cls}`);
    const page = el("div", "project-detail");
    page.setAttribute("aria-busy", "true");
    const head = el("div", "detail-head");
    const titles = el("div", "detail-titles skeleton-stack");
    titles.append(bar("skeleton-line title"), bar("skeleton-line short"));
    head.append(titles);
    const stats = el("div", "detail-stats");
    stats.append(...[1, 2, 3, 4].map(() => skeletonCard("detail-stat")));
    const grid = el("div", "detail-grid");
    grid.append(...[1, 2].map(() => skeletonCard("detail-card")));
    const quote = el("div", "detail-card span-2 skeleton-stack");
    quote.append(bar("skeleton-line short"), ...[1, 2, 3, 4].map(() => bar("skeleton-line")));
    grid.append(quote);
    page.append(backLink(), head, stats, grid);
    scroll.replaceChildren(page);
    renderIcons();
  }

  async function loadDetail(id) {
    renderDetailSkeleton();
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(id)}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Projektet kunne ikke hentes (${res.status}).`);
      if (currentId() !== id) return;
      renderDetail(data);
      document.title = `${data.title} · ${APP_NAME}`;
    } catch (err) {
      console.warn("Projektet kunne ikke hentes:", err);
      if (currentId() !== id) return;
      // Samme opbygning som detaljesiden, så tilbage-linket står samme sted.
      const page = el("div", "project-detail");
      page.append(
        backLink(),
        emptyState({ icon: "triangle-alert", title: "Projektet kunne ikke hentes", text: err.message, action: { label: "Prøv igen", icon: "rotate-cw", onClick: () => loadDetail(id) } }),
      );
      scroll.replaceChildren(page);
      renderIcons();
    }
  }

  // ---------- Routing inden for modulet: #projects eller #projects/<id> ----------

  function currentId() {
    const [module, id] = window.location.hash.replace(/^#/, "").split("/");
    return module === "projects" && id ? decodeURIComponent(id) : null;
  }

  function route() {
    if (window.location.hash.replace(/^#/, "").split("/")[0] !== "projects") return;
    const id = currentId();
    if (id) {
      loadDetail(id);
    } else {
      renderList();
      document.title = `Projekter · ${APP_NAME}`;
      // Tallene opdateres, når man vender tilbage fra et projekt eller fra chatten.
      loadProjects();
    }
    scroll.scrollTop = 0;
  }

  // Modulet nås altid via et hash-link (#projects, #projects/<id>), så hashchange dækker både skift hertil og inden for modulet.
  // Lytteren tilføjes under navigationens egen hashchange-håndtering og fyrer derfor ikke for det første skift; det klarer route() her.
  window.addEventListener("hashchange", route);
  route();
}

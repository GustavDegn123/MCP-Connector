// Projektets detaljeside (#projects/<id>/<fane>) i Projekter-modulet: sidehoved med navn, type, sag, kunde og adresse og seks
// faner: Overblik (fase-stepper, KPI'er, indsigter, det der kræver opmærksomhed, kunde, projektinfo, mails og aktivitet),
// Dokumenter (projektmapperne 00–13), Økonomi (forbrug mod budget, fakturering, tilbud og fakturaer), Tidsplan,
// Ændringsordrer og Efterkalkulation (de tre sidste er under udvikling og viser kun forklarende tomme tilstande).
// Data fra GET /api/projects/:id, hvor analysis er beregnet på serveren (db/project-analysis.ts). Der vises aldrig
// eksempeldata: mangler noget, siger siden hvad og hvilken integration der giver det.
// projects.js opretter den med initProjectDetail(scroll) og kalder show(id, tab) ved hvert skift i adressen.

function initProjectDetail(scroll) {
  const { el, icon, emptyState, renderSourceIcon, renderSourceTag, projectSource } = UiHelpers;
  const { dkk, number, date, percent, deviationClass } = ProjectUi;

  const STATUS_TONES = { ny: "lead", tilbud_sendt: "active", accepteret: "done", i_gang: "active", afsluttet: "done", annulleret: "lost" };
  const statusPill = (status) => el("span", `status-pill tone-${STATUS_TONES[status] || "lead"}`, ProjectUi.statusName(status));
  const typeName = (type) => (type ? type.charAt(0).toUpperCase() + type.slice(1) : null);

  function deviationBadge(pct) {
    const cls = deviationClass(pct);
    return cls ? el("span", `deviation ${cls}`, percent(pct)) : el("span", "", "–");
  }

  function skeletonCard(className) {
    const node = el("div", `${className} skeleton-card`);
    node.setAttribute("aria-hidden", "true");
    node.append(el("span", "skeleton skeleton-line short"), el("span", "skeleton skeleton-line tall"), el("span", "skeleton skeleton-line"));
    return node;
  }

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

  // ----- Dokumentrækker -----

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

  // Blå: Absalos handlinger; grøn: bekræftelser udefra (accept, betaling); orange: økonomi. source er kilden i tidslinjen.
  const TIMELINE = {
    created: { tone: "absalo", source: (e) => (e.source === "inbox" ? ["outlook", "Indbakke"] : ["absalo", "ABSALO"]), text: (e) => SOURCE_TEXT[e.source] || "Projektet blev oprettet" },
    quote_created: { tone: "absalo", source: () => ["absalo", "ABSALO"], text: (e) => `Tilbud v${e.quoteVersion} oprettet` },
    quote_sent: { tone: "absalo", source: () => ["absalo", "ABSALO"], text: (e) => `Tilbud v${e.quoteVersion} sendt til kunden` },
    quote_accepted: { tone: "external", source: () => ["outlook", "Kunden"], text: (e) => `Tilbud v${e.quoteVersion} accepteret` },
    followup: { tone: "absalo", source: () => ["absalo", "ABSALO"], text: (e) => `Opfølgning nr. ${e.followupNumber} sendt${e.quoteVersion ? ` på tilbud v${e.quoteVersion}` : ""}` },
    invoice: { tone: "economy", source: (e) => [e.system || "dinero", SYSTEM_NAMES[e.system] || "Regnskab"], text: (e) => `Faktura ${e.invoiceNumber || "uden nr."} udstedt${typeof e.amount === "number" ? ` (${dkk(e.amount)})` : ""}` },
    invoice_paid: { tone: "external", source: (e) => [e.system || "dinero", SYSTEM_NAMES[e.system] || "Regnskab"], text: (e) => `Faktura ${e.invoiceNumber || "uden nr."} betalt` },
    completed: { tone: "external", source: () => ["absalo", "ABSALO"], text: () => "Projektet blev afsluttet" },
    external_case: { tone: "absalo", source: (e) => [e.system, SYSTEM_NAMES[e.system] || e.system], text: (e) => `Sag #${e.caseNumber || "–"} oprettet i ${SYSTEM_NAMES[e.system] || e.system}` },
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
    sync.append(systems.length ? `✓ Synkroniseret med ${systems.join(" og ")} · Sidst opdateret kl. ${when}` : `Data fra ABSALO · Sidst opdateret kl. ${when}`);
    const node = card("Aktivitet", null, list.children.length ? list : el("p", "detail-muted", "Ingen historik endnu."), sync);
    node.classList.add("span-2");
    return node;
  }

  // ---------- Faner ----------

  const TABS = [
    { key: "overblik", label: "Overblik" },
    { key: "dokumenter", label: "Dokumenter" },
    { key: "okonomi", label: "Økonomi" },
    { key: "tidsplan", label: "Tidsplan" },
    { key: "aendringsordrer", label: "Ændringsordrer" },
    { key: "efterkalkulation", label: "Efterkalkulation" },
  ];
  const TAB_KEYS = new Set(TABS.map((t) => t.key));
  // project: det hentede projekt; view: den viste side ({ id, tabs, panel }); docs: projektets uploadede dokumenter.
  const state = { id: null, tab: "overblik", project: null, loadedAt: null, view: null, docs: null, docsError: null, docSearch: "", openFolders: new Set() };

  const tabHref = (key) => `#projects/${encodeURIComponent(state.id)}${key === "overblik" ? "" : `/${key}`}`;
  const integrationsLink = (label = "Gå til Integrationer →") => {
    const link = el("a", "link detail-integrations-link", label);
    link.href = "#integrations";
    return link;
  };

  // Afrundet bjælke (6px) med spor; tone-done grøn, tone-active gul, tone-danger rød, tone-lead blå.
  function bar(ratio, tone, label, small = false) {
    const track = el("span", `progress-track${small ? " small" : ""}${tone ? ` tone-${tone}` : ""}`);
    track.setAttribute("role", "progressbar");
    track.setAttribute("aria-label", label);
    track.setAttribute("aria-valuemin", "0");
    track.setAttribute("aria-valuemax", "100");
    if (ratio !== null) track.setAttribute("aria-valuenow", String(Math.round(ratio * 100)));
    const fill = el("span", "progress-fill");
    fill.style.width = `${Math.max(0, Math.min(1, ratio ?? 0)) * 100}%`;
    track.append(fill);
    return track;
  }
  const spendTone = (ratio) => (ratio === null ? "" : ratio > 1 ? "danger" : ratio >= 0.8 ? "active" : "done");

  // Kort med ✨ og en forklarende tekst (indsigter og fremtidige funktioner).
  function sparkCard(title, text, extra) {
    const node = el("section", "detail-card spark-card");
    const head = el("header", "spark-head");
    head.append(el("span", "spark-icon", "✨"), el("h3", "detail-card-title", title));
    node.append(head);
    if (text) node.append(el("p", "spark-text", text));
    if (extra) node.append(extra);
    return node;
  }

  // ----- Overblik: fase-stepper -----

  const STEPS = [
    ["tilbud", "Tilbud"],
    ["ordre", "Ordre"],
    ["udforelse", "Udførelse"],
    ["aflevering", "Aflevering"],
    ["garantiperiode", "Garantiperiode"],
  ];

  function phaseStepper(analysis) {
    const box = el("section", "detail-card phase-stepper-card");
    if (analysis.stage === "annulleret") {
      box.append(el("p", "detail-muted", "Projektet er annulleret, så det har ingen faser."));
      return box;
    }
    // Færdig (garantien er udløbet): alle faser er gennemført.
    const current = analysis.stage === "faerdig" ? STEPS.length : STEPS.findIndex(([key]) => key === analysis.stage);
    const list = el("ol", "phase-stepper");
    list.setAttribute("aria-label", "Projektets faser");
    STEPS.forEach(([, label], i) => {
      const done = i < current;
      const active = i === current;
      const step = el("li", `phase-step${done ? " done" : ""}${active ? " active" : ""}`);
      if (active) step.setAttribute("aria-current", "step");
      const dot = el("span", "phase-step-dot");
      if (done) dot.append(icon("check"));
      else dot.append(String(i + 1));
      step.append(dot, el("span", "phase-step-label", label));
      list.append(step);
    });
    box.append(list);
    if (analysis.stage === "faerdig") box.append(el("p", "detail-hint", "Garantiperioden er udløbet, og projektet er færdigt."));
    return box;
  }

  // ----- Overblik: KPI'er -----

  function kpiCard(label, value, { note, barNode, missing } = {}) {
    const node = el("div", `kpi-card${missing ? " no-data" : ""}`);
    node.append(el("span", "kpi-label", label));
    if (missing) {
      node.append(el("span", "kpi-empty", "Ingen data tilgængelig"), el("span", "kpi-note", missing.text));
      if (missing.link) node.append(integrationsLink());
      return node;
    }
    node.append(el("span", "kpi-value", value));
    if (barNode) node.append(barNode);
    if (note) node.append(el("span", "kpi-note", note));
    return node;
  }

  const monthFormat = new Intl.DateTimeFormat("da-DK", { month: "short", year: "numeric" });
  const monthName = (value) => {
    const text = monthFormat.format(new Date(`${value.slice(0, 7)}-15T12:00:00`)).replace(".", "");
    return text.charAt(0).toUpperCase() + text.slice(1);
  };

  function kpiGrid(project) {
    const { kpis, integrations } = project.analysis;
    const grid = el("div", "kpi-grid");
    const erpMissing = { text: "Forbind Ordrestyring eller Minuba under Integrationer for tidsregistrering.", link: true };

    // Dækningsgraden kræver kostpriser fra økonomisystemet; tilbuddets timepriser er salgspriser.
    grid.append(
      kpiCard("Dækningsgrad", null, {
        missing: integrations.economy
          ? { text: "Kræver kostpriser på løn og indkøb fra økonomisystemet, som endnu ikke hentes for projekter." }
          : { text: "Forbind e-conomic, Dinero eller e-regnskab under Integrationer.", link: true },
      }),
    );

    const budget = kpis.budget;
    grid.append(
      budget
        ? kpiCard("Budget brugt", `${budget.pct} %`, { barNode: bar(budget.spent / budget.total, spendTone(budget.spent / budget.total), "Budget brugt"), note: `${dkk(budget.spent)} / ${dkk(budget.total)}` })
        : kpiCard("Budget brugt", null, { missing: { text: "Projektet har intet tilbud med et estimat at måle forbruget mod." } }),
    );

    const hours = kpis.hours;
    grid.append(
      hours && (hours.actual > 0 || integrations.erp)
        ? kpiCard("Timer", `${number(hours.actual)} / ${number(hours.budget)}`, { note: "Registreret / budgetteret", barNode: hours.budget > 0 ? bar(hours.actual / hours.budget, spendTone(hours.actual / hours.budget), "Timer") : null })
        : kpiCard("Timer", null, { missing: hours ? erpMissing : { text: "Tilbuddet har ingen budgetterede timer." } }),
    );

    const progress = kpis.progress;
    const period = progress ? [progress.startDate, progress.endDate].filter(Boolean).map(monthName).join(" – ") : "";
    grid.append(
      progress
        ? kpiCard("Fremdrift", `${progress.pct} %`, { barNode: bar(progress.pct / 100, "lead", "Fremdrift"), note: period || "Ingen slutdato" })
        : kpiCard("Fremdrift", null, { missing: { text: project.analysis.stage === "tilbud" ? "Projektet starter, når tilbuddet er vundet." : "Ingen faktiske tal at måle fremdriften på." } }),
    );
    return grid;
  }

  function insightsCard(insights) {
    const list = el("ul", "insight-list");
    for (const insight of insights) {
      const item = el("li", `insight-item tone-${insight.tone === "danger" ? "danger" : "active"}`);
      item.append(el("span", "status-dot"), el("span", "", insight.text));
      list.append(item);
    }
    return sparkCard("Indsigter", null, list);
  }

  const ATTENTION_ICONS = { approvals: "list-checks", overdue_invoice: "receipt", not_invoiced: "receipt", no_documents: "folder-open", deadline: "calendar-x" };

  function attentionCard(items) {
    const list = el("ul", "attention-list");
    for (const item of items) {
      const row = el("li", "attention-item");
      const target = item.target === "approvals" ? "#approvals" : item.target ? tabHref(item.target) : null;
      const body = el(target ? "a" : "div", "attention-row");
      if (target) body.href = target;
      const tile = el("span", "attention-icon");
      tile.append(icon(ATTENTION_ICONS[item.kind] || "circle-alert"));
      body.append(tile, el("span", "attention-text", item.text));
      if (target) body.append(icon("chevron-right"));
      row.append(body);
      list.append(row);
    }
    return card("Kræver opmærksomhed", el("span", "detail-count", String(items.length)), list);
  }

  function overviewTab(project) {
    const { analysis } = project;
    const parts = [phaseStepper(analysis), kpiGrid(project)];
    if (analysis.insights.length) parts.push(insightsCard(analysis.insights));
    if (analysis.attention.length) parts.push(attentionCard(analysis.attention));

    const customer = project.customer;
    const ref = project.externalRef;
    const customerCard = infoCard(
      "Kunde",
      renderSourceTag(projectSource(project)),
      customer
        ? [
            infoRow("Firma", customer.name),
            infoRow("Kontakt", customer.contactPerson),
            infoRow("E-mail", customer.email, customer.email ? `mailto:${customer.email}` : null),
            infoRow("Telefon", customer.phone, customer.phone ? `tel:${customer.phone.replace(/\s+/g, "")}` : null),
            infoRow("Adresse", customer.address),
          ]
        : [],
      "Projektet har ingen kunde tilknyttet.",
    );
    const projectCard = infoCard(
      "Projektinfo",
      ref ? renderSourceTag(ref.system, `Sag #${ref.caseNumber ?? ref.caseId}`) : renderSourceTag("absalo"),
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
    grid.append(customerCard, projectCard, mailsSection(project));
    if (project.notes) grid.append(notesSection(project));
    grid.append(timelineSection(project, state.loadedAt));
    parts.push(grid);
    return parts;
  }

  // ----- Dokumenter: projektmapperne 00–13 -----

  const FOLDERS = [
    ["00", "Stamdata"],
    ["01", "Kunde og kontrakt"],
    ["02", "Tilbud og kalkulation"],
    ["03", "Projektmateriale"],
    ["04", "Myndighedsgodkendelser"],
    ["05", "Økonomi"],
    ["06", "Tidsplaner"],
    ["07", "Underentreprenører"],
    ["08", "Indkøb og materialer"],
    ["09", "Kvalitetssikring"],
    ["10", "Sikkerhed og miljø"],
    ["11", "Mødereferater"],
    ["12", "Foto og dokumentation"],
    ["13", "Drift og vedligehold"],
  ];

  // Uploadede dokumenter (mappen kommer fra serveren, lib/document-folders.ts) og tilbuddenes PDF'er i 02.
  function documentRows(project) {
    const quotes = project.quotes.map((q) => ({
      folder: "02",
      name: `Tilbud v${q.version}.pdf`,
      row: { iconName: "file-text", name: `Tilbud v${q.version}.pdf`, meta: `${ProjectUi.quoteStatusName(q.status)} · ${date(q.sentAt ?? q.createdAt)}`, href: `/api/quotes/${encodeURIComponent(q.id)}/pdf`, download: true },
    }));
    const uploaded = (state.docs || []).map((doc) => ({
      folder: doc.folder || "03",
      name: doc.fileName,
      row: {
        iconName: DOC_ICONS[doc.kind] || "file",
        name: doc.fileName,
        meta: `${date(doc.createdAt)} · ${DocumentUi.formatSize(doc.fileSize)}`,
        href: DocumentUi.fileUrl(doc),
        onOpen: doc.previewUrl ? () => DocumentUi.openPreview(doc) : null,
        onDelete: async (button) => {
          if (!window.confirm(`Slet "${doc.fileName}"? Det kan ikke fortrydes.`)) return;
          button.disabled = true;
          try {
            await DocumentUi.remove(doc.id);
            state.docs = state.docs.filter((d) => d.id !== doc.id);
            renderTab();
          } catch (err) {
            button.disabled = false;
            window.alert(err.message);
          }
        },
      },
    }));
    return [...uploaded, ...quotes];
  }

  function loadDocs(project) {
    if (state.docs || state.docsError) return;
    DocumentUi.list(`?projectId=${encodeURIComponent(project.id)}`)
      .then((docs) => {
        if (state.project !== project) return;
        state.docs = docs;
        if (state.tab === "dokumenter") renderTab();
      })
      .catch((err) => {
        console.warn("Projektets dokumenter kunne ikke hentes:", err);
        if (state.project !== project) return;
        state.docsError = err.message || "Dokumenterne kunne ikke hentes.";
        if (state.tab === "dokumenter") renderTab();
      });
  }

  function documentsTab(project) {
    loadDocs(project);
    const zone = DocumentUi.uploadZone({
      projectId: project.id,
      compact: true,
      onUploaded: (doc) => {
        state.docs = [doc, ...(state.docs || [])];
        renderTab();
      },
    });

    const toolbar = el("div", "docs-toolbar");
    const search = el("label", "projects-search");
    const input = el("input");
    input.type = "search";
    input.placeholder = "Søg i dokumenter";
    input.setAttribute("aria-label", "Søg i projektets dokumenter");
    input.value = state.docSearch;
    search.append(icon("search"), input);
    const add = el("button", "button");
    add.type = "button";
    add.append(icon("plus"), "Tilføj dokument");
    add.addEventListener("click", () => zone.element.querySelector('input[type="file"]')?.click());
    toolbar.append(search, add);

    const body = el("div", "docs-body");
    const renderFolders = () => {
      if (state.docsError) return body.replaceChildren(el("p", "detail-muted", state.docsError));
      if (!state.docs) return body.replaceChildren(...UiHelpers.skeletons(4));
      const all = documentRows(project);
      if (!all.length) {
        const empty = emptyState({
          icon: "folder-open",
          title: "Ingen dokumenter fundet",
          text: "Forbind Google Drive eller SharePoint under Integrationer for at se projektdokumenter, eller upload dokumenter direkte til projektet.",
        });
        empty.append(integrationsLink());
        return body.replaceChildren(empty);
      }
      const term = state.docSearch.toLowerCase();
      const shown = term ? all.filter((d) => d.name.toLowerCase().includes(term)) : all;
      if (term && !shown.length) return body.replaceChildren(el("p", "project-column-empty", "Ingen dokumenter matcher søgningen."));
      const list = el("ul", "folder-list");
      for (const [id, name] of FOLDERS) {
        const files = shown.filter((d) => d.folder === id);
        if (term && !files.length) continue;
        // Med en søgning er mapperne med træffere foldet ud.
        const open = files.length > 0 && (Boolean(term) || state.openFolders.has(id));
        const item = el("li", `folder${open ? " open" : ""}${files.length ? "" : " empty"}`);
        const head = el("button", "folder-head");
        head.type = "button";
        head.setAttribute("aria-expanded", String(open));
        head.disabled = !files.length;
        head.append(icon(open ? "folder-open" : "folder"), el("span", "folder-number", id), el("span", "folder-name", name), el("span", "folder-count", `${files.length} ${files.length === 1 ? "fil" : "filer"}`));
        if (files.length) head.append(icon(open ? "chevron-up" : "chevron-down"));
        head.addEventListener("click", () => {
          if (state.openFolders.has(id)) state.openFolders.delete(id);
          else state.openFolders.add(id);
          renderFolders();
        });
        item.append(head);
        if (open) {
          const rows = el("ul", "doc-rows folder-files");
          rows.append(...files.map((f) => docRow(f.row)));
          item.append(rows);
        }
        list.append(item);
      }
      body.replaceChildren(list);
      renderIcons();
    };
    input.addEventListener("input", () => {
      state.docSearch = input.value.trim();
      renderFolders();
    });
    renderFolders();

    const hint = el("p", "detail-hint", "Viser dokumenter, der er uploadet til projektet, og tilbuddenes PDF'er. Mappen vælges ud fra filnavnet.");
    return [toolbar, body, zone.element, hint];
  }

  // ----- Økonomi -----

  function spendRow(label, spent, budget, { small = false, emptyText = "Ingen poster i tilbuddet" } = {}) {
    const row = el("div", "spend-row");
    const head = el("div", "spend-head");
    const ratio = budget > 0 ? spent / budget : null;
    head.append(el("span", "spend-label", label), el("span", "spend-value", budget > 0 ? `${dkk(spent)} / ${dkk(budget)}` : emptyText));
    row.append(head, bar(ratio, budget > 0 ? spendTone(ratio) : "", label, small));
    return row;
  }

  function economyTab(project) {
    const { economy, integrations } = project.analysis;
    if (!project.quotes.length && !project.invoices.length) {
      const empty = emptyState({
        icon: "wallet",
        title: "Ingen økonomi endnu",
        text: integrations.economy
          ? "Projektet har hverken et tilbud eller koblede fakturaer. Budgettet kommer fra tilbuddet og faktureringen fra jeres økonomisystem."
          : "Forbind dit økonomisystem under Integrationer for at se budget og fakturering.",
      });
      if (!integrations.economy) empty.append(integrationsLink());
      return [empty];
    }

    const budgetBox = el("div", "spend-list");
    budgetBox.append(...economy.categories.map((c) => spendRow(c.label, c.spent, c.budget)));
    const budgetCard = card("Forbrug mod budget", el("span", "detail-card-note", "Ekskl. moms"), budgetBox, el("p", "detail-hint", "Budget fra tilbuddets linjer; forbrug fra linjernes registrerede timer og materialer."));

    const billing = economy.billing;
    const billingBox = el("div", "spend-list");
    if (billing.contract !== null) {
      const contract = el("div", "spend-row");
      const head = el("div", "spend-head");
      head.append(el("span", "spend-label", "Kontraktsum"), el("span", "spend-value", dkk(billing.contract)));
      contract.append(head, bar(1, "lead", "Kontraktsum"));
      const invoicedRatio = billing.contract > 0 ? billing.invoiced / billing.contract : null;
      const invoiced = el("div", "spend-row");
      const invoicedHead = el("div", "spend-head");
      invoicedHead.append(el("span", "spend-label", "Faktureret"), el("span", "spend-value", `${dkk(billing.invoiced)}${invoicedRatio !== null ? ` · ${Math.round(invoicedRatio * 100)} %` : ""}`));
      invoiced.append(invoicedHead, bar(invoicedRatio, "done", "Faktureret"));
      billingBox.append(contract, invoiced);
      if (billing.unbilled !== null) {
        const unbilled = el("div", "spend-row");
        const unbilledHead = el("div", "spend-head");
        unbilledHead.append(el("span", "spend-label", "Udført arbejde endnu ikke faktureret"), el("span", "spend-value", dkk(billing.unbilled)));
        unbilled.append(unbilledHead, bar(billing.contract > 0 ? billing.unbilled / billing.contract : null, "active", "Udført, ikke faktureret", true));
        billingBox.append(unbilled);
      }
    } else {
      billingBox.append(el("p", "detail-muted", "Projektet har intet tilbud, så der er ingen kontraktsum at måle faktureringen mod."));
    }
    const billingNotes = [el("p", "detail-hint", "Inkl. moms. Kontraktsummen er tilbudsprisen + 25 % moms; det ikke-fakturerede er anslået ud fra fremdriften.")];
    if (!integrations.economy && !project.invoices.length) {
      const note = el("p", "detail-hint");
      note.append("Forbind dit økonomisystem under Integrationer for at se fakturering. ", integrationsLink("Integrationer →"));
      billingNotes.push(note);
    }
    const billingCard = card("Fakturering", null, billingBox, ...billingNotes);

    const grid = el("div", "detail-grid");
    grid.append(budgetCard, billingCard, quoteSection(project), invoicesSection(project));
    return [grid];
  }

  // ----- Tidsplan, Ændringsordrer og Efterkalkulation (under udvikling) -----

  function scheduleTab(project) {
    const parts = [];
    // Tidslinjens måneder fra projektets start til slut (eller et år frem), uden faser, indtil der er tidsplandata.
    const start = new Date(`${project.createdAt.slice(0, 7)}-01T12:00:00`);
    const endValue = project.completedAt ?? project.deadline;
    const end = endValue ? new Date(`${endValue.slice(0, 7)}-01T12:00:00`) : new Date(start.getFullYear(), start.getMonth() + 11, 1, 12);
    const months = [];
    for (const d = new Date(start); d <= end && months.length < 24; d.setMonth(d.getMonth() + 1)) months.push(new Date(d));
    const gantt = el("div", "gantt");
    gantt.style.setProperty("--months", String(Math.max(months.length, 1)));
    const header = el("div", "gantt-row gantt-header");
    const axis = el("div", "gantt-axis");
    axis.append(...months.map((m) => el("span", "gantt-month", monthName(m.toISOString()).replace(/ \d{4}$/, ""))));
    header.append(el("span", "gantt-label", "Fase"), axis);
    const emptyRow = el("div", "gantt-row");
    const track = el("div", "gantt-axis gantt-track");
    track.append(el("span", "gantt-placeholder", "Ingen faser endnu"));
    emptyRow.append(el("span", "gantt-label muted", "–"), track);
    gantt.append(header, emptyRow);
    const legend = el("div", "gantt-legend");
    for (const [cls, label] of [
      ["critical", "Kritisk aktivitet"],
      ["done", "Færdig"],
      ["delayed", "Planlagt, men forsinket"],
    ]) {
      const item = el("span", "gantt-legend-item");
      item.append(el("span", `gantt-swatch ${cls}`), label);
      legend.append(item);
    }
    parts.push(
      emptyState({ icon: "calendar-range", title: "Tidsplanvisning er under udvikling", text: "Snart kan du se og styre din projektplan her. Tidsplaner kan oprettes manuelt eller importeres." }),
      card("Tidsplan", null, gantt, legend),
    );
    return parts;
  }

  function futureTable(columns, emptyTitle, emptyText, iconName) {
    const wrap = el("div", "detail-table-wrap");
    const table = el("table", "detail-table");
    const headRow = el("tr");
    columns.forEach(([label, numeric]) => headRow.append(el("th", numeric ? "num" : "", label)));
    const thead = el("thead");
    thead.append(headRow);
    table.append(thead);
    wrap.append(table, emptyState({ icon: iconName, title: emptyTitle, text: emptyText, compact: true }));
    return wrap;
  }

  function changeOrdersTab() {
    const kpis = el("div", "kpi-grid three");
    for (const [label, note] of [
      ["Varslet", "Afventer kundens godkendelse"],
      ["Godkendt", "Lagt oven i budgettet"],
      ["Faktureret", "Sendt til fakturering"],
    ]) {
      kpis.append(kpiCard(label, "–", { note }));
    }
    return [
      sparkCard("Ændringsordrer", "Ændringsordrer lægges oven i budgettet og sendes automatisk til fakturering, så ekstraarbejde aldrig forbliver ufaktureret."),
      kpis,
      card(
        "Ændringsordrer",
        null,
        futureTable(
          [["Nr."], ["Beskrivelse"], ["Dato"], ["Beløb", 1], ["Status"]],
          "Ingen ændringsordrer endnu",
          "Når du opretter ændringsordrer, vil de blive vist her med status og faktureringsflow.",
          "file-diff",
        ),
      ),
    ];
  }

  function postCalculationTab(project) {
    const closing = project.analysis.stage === "aflevering" || project.analysis.stage === "garantiperiode";
    const cta = el("button", "button");
    cta.type = "button";
    cta.disabled = true;
    cta.title = closing ? "Efterkalkulation er under udvikling" : "Bliver tilgængelig, når projektet er afleveret";
    cta.append(icon("lock"), "Luk projekt og opdatér erfaringstal");
    return [
      sparkCard("Efterkalkulation", "Når projektet lukkes, opdateres erfaringstallene med den faktiske tid og pris, så næste tilbud bliver mere præcist.", cta),
      card(
        "Efterkalkulation",
        null,
        futureTable(
          [["Komponent"], ["Budget (timer)", 1], ["Faktisk (timer)", 1], ["Afvigelse (%)", 1], ["Nyt erfaringstal (t/m²)", 1]],
          "Efterkalkulation bliver tilgængelig, når projektet afsluttes",
          "Her vil du kunne se afvigelser og opdatere erfaringstal.",
          "calculator",
        ),
      ),
    ];
  }

  // ---------- Siden ----------

  const TAB_RENDERERS = {
    overblik: overviewTab,
    dokumenter: documentsTab,
    okonomi: economyTab,
    tidsplan: scheduleTab,
    aendringsordrer: changeOrdersTab,
    efterkalkulation: postCalculationTab,
  };

  function renderTab() {
    const view = state.view;
    if (!view || !state.project) return;
    for (const [key, tab] of view.tabs) {
      const selected = key === state.tab;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
    }
    view.panel.setAttribute("aria-labelledby", `project-tab-${state.tab}`);
    view.panel.replaceChildren(...TAB_RENDERERS[state.tab](state.project));
    view.panel.classList.remove("switching");
    void view.panel.offsetWidth;
    view.panel.classList.add("switching");
    renderIcons();
  }

  function renderPage(project) {
    const head = el("header", "detail-head");
    const titles = el("div", "detail-titles");
    const title = el("h1", "detail-title", project.title);
    const type = typeName(project.type);
    if (type) title.append(el("span", "detail-type", type));
    const ref = project.externalRef;
    const meta = el("div", "detail-meta");
    meta.append(statusPill(project.status));
    for (const part of [ref ? `Sag #${ref.caseNumber ?? ref.caseId}` : null, project.customer?.name, project.address ?? project.customer?.address]) {
      if (part) meta.append(el("span", "", part));
    }
    titles.append(title, meta);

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
    // Ny tilbudsversion på sagen (fx et tillægstilbud); åbner tilbudssiden. Kræver en kunde på sagen.
    const newQuote = el("button", "button secondary");
    newQuote.type = "button";
    newQuote.append(icon("file-plus"), "Nyt tilbud");
    if (!project.customer) {
      newQuote.disabled = true;
      newQuote.title = "Sagen har ingen kunde. Tilknyt en kunde, før der laves et tilbud.";
    }
    newQuote.addEventListener("click", async () => {
      newQuote.disabled = true;
      try {
        await NewQuote.forProject(project.id);
      } catch (err) {
        newQuote.disabled = false;
        window.alert(err.message);
      }
    });
    actions.append(chat, newQuote, edit);
    head.append(titles, actions);

    // Fanerne som på Godkendelser (approvals.css); hver fane er et link, så adressen og browserens frem/tilbage følger med.
    const tabbar = el("div", "approvals-tabbar detail-tabbar");
    const tabsBox = el("div", "approvals-tabs");
    tabsBox.setAttribute("role", "tablist");
    tabsBox.setAttribute("aria-label", "Projektets faner");
    const tabs = new Map(
      TABS.map(({ key, label }) => {
        const tab = el("a", "approvals-tab", label);
        tab.id = `project-tab-${key}`;
        tab.href = tabHref(key);
        tab.setAttribute("role", "tab");
        tab.setAttribute("aria-controls", "project-tab-panel");
        tabsBox.append(tab);
        return [key, tab];
      }),
    );
    tabsBox.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
      const index = TABS.findIndex((t) => t.key === state.tab);
      const next = TABS[(index + (event.key === "ArrowRight" ? 1 : -1) + TABS.length) % TABS.length];
      window.location.hash = tabHref(next.key);
      tabs.get(next.key)?.focus();
    });
    tabbar.append(tabsBox);

    const panel = el("div", "detail-tab-panel");
    panel.id = "project-tab-panel";
    panel.setAttribute("role", "tabpanel");

    const page = el("div", "project-detail fade-in");
    page.append(backLink(), head, tabbar, panel);
    scroll.replaceChildren(page);
    state.view = { tabs, panel, page };
    renderTab();
  }

  function renderSkeleton() {
    const line = (cls) => el("span", `skeleton ${cls}`);
    const page = el("div", "project-detail");
    page.setAttribute("aria-busy", "true");
    const head = el("div", "detail-head");
    const titles = el("div", "detail-titles skeleton-stack");
    titles.append(line("skeleton-line title"), line("skeleton-line short"));
    head.append(titles);
    const tabs = el("div", "detail-tabbar skeleton-stack");
    tabs.append(line("skeleton-line"));
    const kpis = el("div", "kpi-grid");
    kpis.append(...[1, 2, 3, 4].map(() => skeletonCard("kpi-card")));
    const grid = el("div", "detail-grid");
    grid.append(...[1, 2].map(() => skeletonCard("detail-card")));
    page.append(backLink(), head, tabs, kpis, grid);
    scroll.replaceChildren(page);
    state.view = null;
    renderIcons();
  }

  async function load(id) {
    state.project = null;
    state.docs = null;
    state.docsError = null;
    state.docSearch = "";
    state.openFolders = new Set();
    renderSkeleton();
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(id)}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Projektet kunne ikke hentes (${res.status}).`);
      if (state.id !== id) return;
      state.project = data;
      state.loadedAt = new Date();
      renderPage(data);
      document.title = `${data.title} · ${APP_NAME}`;
    } catch (err) {
      console.warn("Projektet kunne ikke hentes:", err);
      if (state.id !== id) return;
      const page = el("div", "project-detail");
      page.append(backLink(), emptyState({ icon: "triangle-alert", title: "Projektet kunne ikke hentes", text: err.message, action: { label: "Prøv igen", icon: "rotate-cw", onClick: () => load(id) } }));
      scroll.replaceChildren(page);
      state.view = null;
      renderIcons();
    }
  }

  // Samme projekt: kun fanen skiftes (ingen ny hentning); andet projekt: hentes forfra.
  function show(id, tab) {
    const nextTab = TAB_KEYS.has(tab) ? tab : "overblik";
    const sameProject = state.id === id && state.view && scroll.contains(state.view.page);
    state.id = id;
    state.tab = nextTab;
    if (sameProject) {
      renderTab();
      return false;
    }
    load(id);
    return true;
  }

  return { show };
}

// Handlinger-modulet: en kø med foreslåede, igangværende og afsluttede handlinger.
// Foreslåede bygges af orgens porteføljedata (/api/reports/portfolio, samme tal som rapporterne og chatten); "Kør" åbner chatten
// med en forudfyldt besked, så det rigtige tool kører med bekræftelse og audit-log. Igangværende er mock-data til demoen;
// afsluttede hentes fra audit-loggen (/api/audit). navigation.js kalder initActions(section) første gang modulet vises.

// Lejemål, der udløber inden for så mange måneder, foreslås som handling.
const LEASE_HORIZON_MONTHS = 6;
const MS_PER_MONTH = 30.44 * 24 * 60 * 60 * 1000;

const actionDecimal = new Intl.NumberFormat("da-DK", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const actionWhole = new Intl.NumberFormat("da-DK", { maximumFractionDigits: 0 });
const actionLongDate = new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
const actionDate = (iso) => actionLongDate.format(new Date(`${iso}T00:00:00Z`));
const actionQuarter = (quarter) => quarter.replace(/^(\d{4})-(Q\d)$/, "$2 $1");

// Uden porteføljedata: kun den generelle rykker-handling (e-conomic).
const GENERIC_REMINDER = {
  id: "reminders",
  title: "Tjek forfaldne fakturaer",
  description: "Find fakturaer, der er over forfald, og send en venlig påmindelse til kunderne.",
  icon: "zap",
  category: "Auto-handling",
  source: "economic",
  button: "Kør",
  prompt: "Find forfaldne fakturaer og send rykkere til kunderne",
};

function suggestedActions(data) {
  if (!data?.kpis) return [GENERIC_REMINDER];
  const props = data.properties;
  const asOf = new Date(`${data.as_of}T00:00:00Z`);
  const actions = [];

  // Demo-scenarie: faktura #2 i Kartagos Dinero (bogført, ikke forfalden endnu). Påmindelsen sendes som mail
  // via Outlook/Gmail; send_payment_reminder kræver e-conomic, så prompten peger på Dinero.
  actions.push({
    id: "payment-reminder",
    title: "Send betalingspåmindelse",
    description: "Faktura #2 til Fjord Rådgivning A/S på 47.500 DKK forfalder d. 27. oktober. Send en venlig påmindelse.",
    icon: "bell",
    category: "Auto-handling",
    source: "dinero",
    button: "Send påmindelse",
    prompt: "Send en venlig betalingspåmindelse til Fjord Rådgivning A/S vedrørende faktura #2 i Dinero på 47.500 DKK med forfald d. 27. oktober 2026",
  });

  const expiring = props
    .flatMap((p) => p.leases.filter((l) => l.lease_end).map((l) => ({ ...l, property: p, months: (new Date(`${l.lease_end}T00:00:00Z`) - asOf) / MS_PER_MONTH })))
    .filter((l) => l.months >= 0 && l.months <= LEASE_HORIZON_MONTHS)
    .sort((a, b) => a.months - b.months)[0];
  if (expiring) {
    const months = Math.max(1, Math.round(expiring.months));
    actions.push({
      id: "lease-expiry",
      title: `Lejemål udløber om ${months} ${months === 1 ? "måned" : "måneder"}`,
      description: `${expiring.tenant_name} i ${expiring.property.name}: ${actionWhole.format(expiring.leased_sqm)} m² og ${actionDecimal.format(expiring.annual_rent / 1e6)} mio. kr. i årlig leje. Udløber ${actionDate(expiring.lease_end)}.`,
      icon: "calendar-clock",
      category: "Udlejning",
      source: "portfolio",
      button: "Se lejemål",
      prompt: `Lejemålet med ${expiring.tenant_name} i ${expiring.property.name} udløber ${actionDate(expiring.lease_end)}. Vis lejemålets detaljer og hvad udløbet betyder for udlejningsgrad og WAULT, og skriv et udkast til en mail til lejeren om forlængelse.`,
    });
  }

  const last = data.quarterly_noi.at(-1);
  if (last) {
    const quarter = actionQuarter(last.quarter);
    actions.push({
      id: "quarter-report",
      title: `Kvartalsrapport ${quarter} klar til review`,
      description: `NOI på ${actionDecimal.format(last.noi / 1e6)} mio. kr. i ${quarter} og en udlejningsgrad på ${actionDecimal.format(data.kpis.occupancy * 100)} %. Gennemgå tallene, før rapporten sendes til investorerne.`,
      icon: "bar-chart-3",
      category: "Rapport",
      source: "portfolio",
      button: "Gennemgå",
      prompt: `Gennemgå kvartalsrapporten for ${quarter}: opsummér NOI-udviklingen, udlejningsgraden og de vigtigste risici, og lav en kort præsentation til investorerne.`,
    });
  }

  const danish = props.filter((p) => p.country === "DK");
  if (danish.length) {
    actions.push({
      id: "valuations",
      title: "Tjek offentlige vurderinger fra Resights",
      description: `Hent de seneste offentlige ejendomsvurderinger for porteføljens ${danish.length} danske ejendomme og sammenlign dem med markedsværdien.`,
      icon: "building-2",
      category: "Data",
      source: "resights",
      button: "Hent vurderinger",
      prompt: `Hent de offentlige ejendomsvurderinger fra Resights for vores ${danish.length} danske ejendomme (${danish.map((p) => p.address).join("; ")}) og sammenlign dem med markedsværdien i porteføljen.`,
    });
  }
  return actions;
}

// Starttidspunkter regnes fra sideindlæsningen, så "startet for 2 min siden" passer under demoen.
const RUNNING_ACTIONS = [
  { id: "contact-sync", title: "Synkroniserer kontaktdata fra Outlook → e-conomic", icon: "refresh-cw", progress: 67, startedAt: Date.now() - 2 * 60_000 },
  { id: "esg-report", title: "Genererer ESG-rapport 2026", icon: "leaf", progress: null, startedAt: Date.now() - 45_000 },
];

// Vises kun, hvis audit-loggen ikke kan hentes eller er tom.
const EXAMPLE_COMPLETED = [
  { description: "Sendt rykkermail til Ejendom Nord ApS", toolName: "send_payment_reminder", connector: "economic", createdAt: "2026-10-13T14:32:00+02:00", confirmed: true },
  { description: "Oprettet udkast til faktura #1042", toolName: "create_draft_invoice", connector: "economic", createdAt: "2026-10-13T11:05:00+02:00", confirmed: true },
  { description: "Søgt ejendomme i Aarhus over 20 mio.", toolName: "search_properties", connector: "resights", createdAt: "2026-10-12T16:48:00+02:00", confirmed: false },
  { description: "Booket fremvisning på Åboulevarden 23", toolName: "create_event", connector: "outlook", createdAt: "2026-10-12T10:20:00+02:00", confirmed: true },
  { description: "Sendt lejeopkrævning til Holm & Co", toolName: "send_message", connector: "outlook", createdAt: "2026-10-11T09:14:00+02:00", confirmed: true },
  { description: "Oprettet kontakt: Vesterbro Ejendomme ApS", toolName: "dinero_create_contact", connector: "dinero", createdAt: "2026-10-10T15:02:00+02:00", confirmed: true },
];

function initActions(section) {
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const icon = (name, className = "") => {
    const i = el("i", className);
    i.dataset.lucide = name;
    i.setAttribute("aria-hidden", "true");
    return i;
  };
  const sourceBadge = (key) => {
    const badge = el("span", "action-source");
    if (key && CONNECTOR_META[key]) badge.append(connectorIcon(key, 14), CONNECTOR_META[key].name);
    else badge.append("Platform");
    return badge;
  };

  section.classList.add("module-actions");
  section.innerHTML = `
    <header class="topbar module-topbar">
      <button type="button" class="icon-button menu-button" data-nav-toggle aria-label="Vis menu" aria-controls="sidebar" aria-expanded="false">
        <i data-lucide="menu" aria-hidden="true"></i>
      </button>
      <h1 class="module-title">Handlinger</h1>
    </header>
    <div class="module-scroll actions-page">
      <div class="actions-head">
        <h2 class="actions-title">Handlinger</h2>
        <p class="actions-subtitle">Opgaver, automatiseringer og agenter</p>
      </div>
      <div class="action-board">
        <section class="action-col" aria-labelledby="col-suggested"><header><h3 id="col-suggested">Foreslåede</h3><span class="action-count"></span></header><ul class="action-list" data-list="suggested"></ul></section>
        <section class="action-col" aria-labelledby="col-running"><header><h3 id="col-running">Igangværende</h3><span class="action-count"></span></header><ul class="action-list" data-list="running"></ul></section>
        <section class="action-col" aria-labelledby="col-done"><header><h3 id="col-done">Afsluttede</h3><span class="action-count"></span></header><ul class="action-list" data-list="done"></ul><p class="action-note" hidden></p></section>
      </div>
    </div>`;

  const list = (name) => section.querySelector(`[data-list="${name}"]`);
  // null = henter endnu
  let suggested = null;
  const running = RUNNING_ACTIONS.map((a) => ({ ...a }));
  let completed = [];

  function setCount(name, count) {
    list(name).closest(".action-col").querySelector(".action-count").textContent = String(count);
  }

  function relativeTime(ms) {
    const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 10) return "lige nu";
    if (s < 60) return `${s} sek siden`;
    const m = Math.round(s / 60);
    return m < 60 ? `${m} min siden` : `${Math.round(m / 60)} t siden`;
  }

  // "13. okt kl. 14:32"
  const dateParts = new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  function formatDone(iso) {
    const p = Object.fromEntries(dateParts.formatToParts(new Date(iso)).map((part) => [part.type, part.value]));
    return `${p.day}. ${p.month.replace(".", "")} kl. ${p.hour}:${p.minute}`;
  }

  // ---------- Foreslåede ----------

  function renderSuggested() {
    if (suggested === null) {
      list("suggested").replaceChildren(el("li", "action-empty", "Henter forslag…"));
      setCount("suggested", 0);
      return;
    }
    list("suggested").replaceChildren(
      ...suggested.map((action) => {
        const li = el("li", "action-card");
        const tile = el("span", "action-icon");
        tile.append(icon(action.icon));
        const body = el("div", "action-body");
        const meta = el("div", "action-meta");
        meta.append(el("span", "action-category", action.category), sourceBadge(action.source));
        body.append(el("h4", "action-title", action.title), el("p", "action-desc", action.description), meta);
        const button = el("button", "button action-run", action.button);
        button.type = "button";
        button.title = "Åbner chatten med beskeden klar til at sende";
        button.addEventListener("click", () => run(action));
        const foot = el("div", "action-foot");
        foot.append(button);
        li.append(tile, body, foot);
        return li;
      }),
    );
    if (!suggested.length) list("suggested").append(el("li", "action-empty", "Ingen forslag lige nu."));
    setCount("suggested", suggested.length);
    renderIcons();
  }

  // "Kør" åbner en ny samtale med beskeden klar i feltet; chatten kører de rigtige tools, beder om bekræftelse
  // før skrivende handlinger (fx rykkere) og logger dem i audit-loggen, så de dukker op under Afsluttede.
  function run(action) {
    draftInChat(action.prompt);
  }

  // ---------- Igangværende ----------

  function renderRunning() {
    list("running").replaceChildren(
      ...running.map((job) => {
        const li = el("li", "action-card is-running");
        li.dataset.job = job.id;
        const tile = el("span", "action-icon");
        tile.append(icon(job.icon));
        const body = el("div", "action-body");
        const status = el("div", "action-status");
        if (job.progress === null) {
          status.append(icon("loader-2", "spin"), el("span", "", "Arbejder…"));
        } else {
          const bar = el("span", "action-progress");
          bar.setAttribute("role", "progressbar");
          bar.setAttribute("aria-valuemin", "0");
          bar.setAttribute("aria-valuemax", "100");
          bar.setAttribute("aria-valuenow", String(job.progress));
          const fill = el("span", "action-progress-fill");
          fill.style.width = `${job.progress}%`;
          bar.append(fill);
          status.append(bar, el("span", "action-percent", `${job.progress} %`));
        }
        const started = el("p", "action-started", `Startet ${relativeTime(job.startedAt)}`);
        started.dataset.startedAt = String(job.startedAt);
        body.append(el("h4", "action-title", job.title), status, started);
        li.append(tile, body);
        return li;
      }),
    );
    if (!running.length) list("running").append(el("li", "action-empty", "Ingen handlinger kører lige nu."));
    setCount("running", running.length);
    renderIcons();
  }

  // Procent og "startet for …" holdes opdateret uden at bygge kortene om.
  setInterval(() => {
    for (const p of list("running").querySelectorAll(".action-started")) p.textContent = `Startet ${relativeTime(Number(p.dataset.startedAt))}`;
    for (const job of running) {
      const percent = list("running").querySelector(`[data-job="${job.id}"] .action-percent`);
      if (percent && job.progress !== null) percent.textContent = `${job.progress} %`;
    }
  }, 1000);

  // ---------- Afsluttede ----------

  function renderCompleted() {
    const items = completed;
    list("done").replaceChildren(
      ...items.map((entry) => {
        const li = el("li", "action-row");
        const check = el("span", "action-check");
        check.append(icon("check"));
        const body = el("div", "action-body");
        const meta = el("div", "action-meta");
        meta.append(el("time", "action-time", formatDone(entry.createdAt)), sourceBadge(entry.connector));
        const name = el("p", "action-tool", entry.toolName);
        body.append(el("h4", "action-title", entry.description), meta);
        const status = el("span", `action-badge ${entry.confirmed ? "confirmed" : "auto"}`, entry.confirmed ? "Godkendt" : "Automatisk");
        status.title = entry.confirmed ? "Godkendt af brugeren før udførelse" : "Udført uden særskilt godkendelse";
        body.append(name);
        li.append(check, body, status);
        return li;
      }),
    );
    if (!items.length) list("done").append(el("li", "action-empty", "Henter…"));
    setCount("done", items.length);
    renderIcons();
  }

  async function loadCompleted() {
    const note = section.querySelector(".action-note");
    try {
      const res = await fetch("/api/audit?limit=20");
      if (!res.ok) throw new Error();
      const { entries } = await res.json();
      if (!Array.isArray(entries) || !entries.length) throw new Error("tom");
      completed = entries;
      note.hidden = true;
    } catch {
      completed = EXAMPLE_COMPLETED;
      note.textContent = "Viser eksempler – der er ingen registrerede handlinger at vise endnu.";
      note.hidden = false;
    }
    renderCompleted();
  }

  document.addEventListener("modulechange", (event) => {
    if (event.detail.module === "actions") document.title = `Handlinger · ${document.getElementById("brand-name").textContent}`;
  });
  document.title = `Handlinger · ${document.getElementById("brand-name").textContent}`;

  async function loadSuggested() {
    let data = null;
    try {
      const res = await fetch("/api/reports/portfolio");
      if (res.ok) data = await res.json();
    } catch (err) {
      console.error("Kunne ikke hente porteføljedata til forslag:", err);
    }
    suggested = suggestedActions(data);
    renderSuggested();
  }

  renderSuggested();
  renderRunning();
  renderCompleted();
  loadSuggested();
  loadCompleted();
}

// Handlinger-modulet: en kø med foreslåede, igangværende og afsluttede handlinger.
// Foreslåede er faste forslag (SUGGESTED_ACTIONS); "Kør" åbner chatten med en forudfyldt besked, så det rigtige tool kører
// med bekræftelse og audit-log. Igangværende er mock-data til demoen;
// afsluttede hentes fra audit-loggen (/api/audit). navigation.js kalder initActions(section) første gang modulet vises.

// Foreslåede handlinger til en håndværkervirksomhed. Hver prompt kører i chatten med de systemer, brugeren har forbundet.
const SUGGESTED_ACTIONS = [
  {
    id: "reminders",
    title: "Tjek forfaldne fakturaer",
    description: "Find fakturaer, der er over forfald, og send en venlig påmindelse til kunderne.",
    icon: "bell",
    category: "Fakturering",
    source: "economic",
    button: "Kør",
    prompt: "Find forfaldne fakturaer og send rykkere til kunderne",
  },
  {
    id: "quote-follow-up",
    title: "Følg op på tilbud uden svar",
    description: "Find tilbud sendt til kunder de seneste 14 dage, som ikke er besvaret, og skriv et udkast til en opfølgning.",
    icon: "file-text",
    category: "Tilbud",
    source: "outlook",
    button: "Find tilbud",
    prompt: "Find tilbud, jeg har sendt til kunder i mailen de seneste 14 dage, som ikke er besvaret. Lav en oversigt og skriv et kort udkast til en opfølgningsmail til hver kunde.",
  },
  {
    id: "material-orders",
    title: "Overblik over materialeleveringer",
    description: "Saml ordrebekræftelser og leveringsmails fra leverandører, så du kan se, hvad der kommer hvornår.",
    icon: "truck",
    category: "Materialer",
    source: "outlook",
    button: "Lav overblik",
    prompt: "Find ordrebekræftelser og leveringsmails fra leverandører de seneste 14 dage og lav en tabel med leverandør, materialer, sag og leveringsdato.",
  },
  {
    id: "week-plan",
    title: "Planlæg ugens sager",
    description: "Gennemgå kalender og mails for ugen, og få en oversigt over aftaler med kunder og underentreprenører.",
    icon: "calendar-clock",
    category: "Sagsstyring",
    source: "outlook",
    button: "Planlæg",
    prompt: "Gennemgå min kalender og mails for denne uge og lav en oversigt pr. sag: aftaler med kunder og underentreprenører, og hvad der mangler opfølgning.",
  },
];

// Starttidspunkter regnes fra sideindlæsningen, så "startet for 2 min siden" passer under demoen.
const RUNNING_ACTIONS = [
  { id: "contact-sync", title: "Synkroniserer kontaktdata fra Outlook → e-conomic", icon: "refresh-cw", progress: 67, startedAt: Date.now() - 2 * 60_000 },
  { id: "case-summary", title: "Samler timer og materialer til fakturakladde", icon: "clipboard-list", progress: null, startedAt: Date.now() - 45_000 },
];

// Vises kun, hvis audit-loggen ikke kan hentes eller er tom.
const EXAMPLE_COMPLETED = [
  { description: "Sendt rykkermail til Hansen Tømrer & Snedker ApS", toolName: "send_payment_reminder", connector: "economic", createdAt: "2026-10-13T14:32:00+02:00", confirmed: true },
  { description: "Oprettet udkast til faktura #1042 (badeværelse, Vestergade)", toolName: "create_draft_invoice", connector: "economic", createdAt: "2026-10-13T11:05:00+02:00", confirmed: true },
  { description: "Booket besigtigelse hos kunde i Viby J", toolName: "create_event", connector: "outlook", createdAt: "2026-10-12T10:20:00+02:00", confirmed: true },
  { description: "Sendt tilbud på tagrenovering til familien Holm", toolName: "send_message", connector: "outlook", createdAt: "2026-10-11T09:14:00+02:00", confirmed: true },
  { description: "Oprettet kontakt: Jensen VVS ApS", toolName: "dinero_create_contact", connector: "dinero", createdAt: "2026-10-10T15:02:00+02:00", confirmed: true },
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
  const suggested = SUGGESTED_ACTIONS;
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

  renderSuggested();
  renderRunning();
  renderCompleted();
  loadCompleted();
}

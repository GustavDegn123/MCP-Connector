// Handlinger-modulet: en kø med foreslåede, igangværende og afsluttede handlinger.
// Foreslåede og igangværende er mock-data til demoen; afsluttede hentes fra audit-loggen (/api/audit).
// En foreslået handling, der køres, gennemløber "Igangværende" og ender i "Afsluttede" (kun i browseren).
// navigation.js kalder initActions(section) første gang modulet vises.

const SUGGESTED_ACTIONS = [
  {
    id: "reminders",
    tool: "send_payment_reminder",
    title: "Send rykkere for 3 forfaldne fakturaer",
    description: "3 fakturaer på i alt 184.250 kr. er over forfald. Send en venlig påmindelse til hver kunde.",
    icon: "zap",
    category: "Auto-handling",
    source: "economic",
    button: "Kør",
    running: "Sender rykkere",
    done: "Sendt rykkere for 3 forfaldne fakturaer",
  },
  {
    id: "investor-meeting",
    tool: "create_event",
    title: "Book kvartalsmøde med investorer",
    description: "Find et tidspunkt i uge 44, hvor partnerne er ledige, og send invitation til investorkredsen.",
    icon: "calendar",
    category: "Kalender",
    source: "outlook",
    button: "Planlæg",
    running: "Finder ledige tidspunkter",
    done: "Booket kvartalsmøde med investorer",
  },
  {
    id: "valuations",
    tool: "get_property",
    title: "Opdater ejendomsvurderinger fra Resights",
    description: "Hent de nyeste offentlige vurderinger for 34 ejendomme og opdater porteføljedata.",
    icon: "building-2",
    category: "Data",
    source: "resights",
    button: "Synkronisér",
    running: "Henter vurderinger",
    done: "Opdateret ejendomsvurderinger for 34 ejendomme",
  },
  {
    id: "q3-report",
    tool: "generate_presentation",
    title: "Generer Q3 investorrapport",
    description: "Saml NOI, udlejning og nøgletal for Kartago Fund I i en rapport klar til udsendelse.",
    icon: "bar-chart-3",
    category: "Rapport",
    source: null,
    button: "Generer",
    running: "Genererer rapport",
    done: "Genereret Q3 investorrapport",
  },
];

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

// Hvor længe en startet demo-handling kører, før den står som udført.
const DEMO_RUN_MS = 7000;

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
    <div class="toast" role="status" hidden></div>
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
    </div>
    <dialog class="modal action-dialog" aria-labelledby="action-dialog-title">
      <form method="dialog">
        <h2 id="action-dialog-title">Er du sikker?</h2>
        <p class="action-dialog-text"></p>
        <div class="actions">
          <button type="submit" class="button secondary" value="cancel">Annullér</button>
          <button type="submit" class="button" value="run">Ja, kør</button>
        </div>
      </form>
    </dialog>`;

  const list = (name) => section.querySelector(`[data-list="${name}"]`);
  const toastEl = section.querySelector(".toast");
  const dialog = section.querySelector(".action-dialog");
  let suggested = [...SUGGESTED_ACTIONS];
  const running = RUNNING_ACTIONS.map((a) => ({ ...a }));
  let completed = [];
  let demoCompleted = []; // kørt i denne session, vises øverst i Afsluttede

  let toastTimer;
  function toast(text) {
    toastEl.className = "toast success";
    toastEl.textContent = text;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toastEl.hidden = true), 4000);
  }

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
        button.addEventListener("click", () => confirmRun(action));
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

  // Bekræftelsen: formularen (method="dialog") lukker selv dialogen; submitter fortæller hvilken knap.
  let pending = null;
  function confirmRun(action) {
    pending = action;
    dialog.querySelector(".action-dialog-text").textContent = `${action.title}. ${action.description}`;
    dialog.showModal();
  }
  dialog.querySelector("form").addEventListener("submit", (event) => {
    const action = pending;
    pending = null;
    if (action && event.submitter?.value === "run") start(action);
  });
  dialog.addEventListener("cancel", () => (pending = null));

  // Demo: handlingen flyttes til Igangværende, fylder progress-baren og ender i Afsluttede.
  function start(action) {
    suggested = suggested.filter((a) => a.id !== action.id);
    const job = { id: action.id, title: action.running, icon: action.icon, progress: 0, startedAt: Date.now(), action };
    running.unshift(job);
    renderSuggested();
    renderRunning();
    toast("✅ Handling startet");
    const startedAt = Date.now();
    const tick = setInterval(() => {
      job.progress = Math.min(100, Math.round(((Date.now() - startedAt) / DEMO_RUN_MS) * 100));
      const bar = list("running").querySelector(`[data-job="${job.id}"] .action-progress-fill`);
      if (bar) bar.style.width = `${job.progress}%`;
      if (job.progress < 100) return;
      clearInterval(tick);
      running.splice(running.indexOf(job), 1);
      demoCompleted.unshift({ description: action.done, toolName: action.tool, connector: action.source, createdAt: new Date().toISOString(), confirmed: true });
      renderRunning();
      renderCompleted();
      toast(`✅ ${action.done}`);
    }, 200);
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
    const items = [...demoCompleted, ...completed];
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

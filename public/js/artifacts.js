// Artefakt-panelet: struktureret output (indtil videre præsentationer) vises til højre for chatten.
// chat.js kalder artifacts.reset/load/add/open/card; alt indhold sættes som tekst, aldrig som HTML.

const artifacts = (() => {
  const $id = (id) => document.getElementById(id);
  const app = $id("app");
  const panel = $id("artifact-panel");
  const body = $id("artifact-body");
  const resizer = $id("artifact-resizer");
  const versionSelect = $id("artifact-version");
  const mobile = window.matchMedia("(max-width: 767px)");

  const TYPE_LABELS = { presentation: "Præsentation", html: "Rapport", table: "Tabel", code: "Kode" };
  const TYPE_ICONS = {
    presentation:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M12 16v4M8 20h8M7 12l3-3 2 2 4-4"/></svg>',
    html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M8 14h8"/></svg>',
    table: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M3 15h18M10 4v16"/></svg>',
    code: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 8l-4 4 4 4M16 8l4 4-4 4M14 5l-4 14"/></svg>',
  };

  // Samtalens artefakter (alle versioner, uden indhold) og hentet indhold pr. id.
  let list = [];
  const cache = new Map();
  let current = null;
  let slideIndex = 0;
  let loadToken = 0; // åbning af ét artefakt
  let listToken = 0; // listen for samtalen

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function typeIcon(type) {
    const span = el("span", "artifact-icon");
    span.setAttribute("aria-hidden", "true");
    span.innerHTML = TYPE_ICONS[type] || TYPE_ICONS.presentation; // konstanter fra denne fil
    return span;
  }

  // Versionerne af et artefakt deler rootId (første version).
  const rootOf = (item) => item.rootId || item.id;
  const versionsOf = (rootId) => list.filter((a) => rootOf(a) === rootId).sort((a, b) => a.version - b.version);
  const latestOf = (rootId) => versionsOf(rootId).at(-1);

  function summary(artifact) {
    const parent = artifact.parentId && list.find((a) => a.id === artifact.parentId);
    const { content: _content, ...rest } = artifact;
    return { ...rest, rootId: parent ? rootOf(parent) : artifact.rootId || artifact.id };
  }

  // --- Panel: åbn, luk, bredde ---

  const WIDTH_KEY = "artifact-width";
  function savedWidth() {
    try {
      const value = Number(localStorage.getItem(WIDTH_KEY));
      return value > 0 ? value : null;
    } catch {
      return null;
    }
  }
  function setWidth(px) {
    // Chat-modulet (uden sidebaren) deles mellem chat og panel; chatten beholder mindst 380px.
    const max = Math.max(360, panel.parentElement.clientWidth - 380);
    const width = Math.round(Math.min(Math.max(px, 360), max));
    app.style.setProperty("--artifact-w", `${width}px`);
    return width;
  }
  const initialWidth = savedWidth();
  if (initialWidth) setWidth(initialWidth);

  function setOpen(open) {
    app.classList.toggle("artifact-open", open);
    panel.setAttribute("aria-hidden", String(!open));
    if (!open && document.fullscreenElement) document.exitFullscreen().catch(() => {});
  }

  function close() {
    setOpen(false);
    renderList();
  }

  // Træk i håndtaget for at ændre bredden; pile-taster virker også.
  resizer.addEventListener("pointerdown", (event) => {
    if (mobile.matches) return;
    event.preventDefault();
    resizer.setPointerCapture(event.pointerId);
    app.classList.add("artifact-resizing");
    const right = app.getBoundingClientRect().right;
    const move = (e) => setWidth(right - e.clientX);
    const up = () => {
      app.classList.remove("artifact-resizing");
      resizer.removeEventListener("pointermove", move);
      try { localStorage.setItem(WIDTH_KEY, String(panel.getBoundingClientRect().width)); } catch {}
    };
    resizer.addEventListener("pointermove", move);
    resizer.addEventListener("pointerup", up, { once: true });
    resizer.addEventListener("pointercancel", up, { once: true });
  });
  resizer.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const width = setWidth(panel.getBoundingClientRect().width + (event.key === "ArrowLeft" ? 40 : -40));
    try { localStorage.setItem(WIDTH_KEY, String(width)); } catch {}
  });
  const reapplyWidth = () => {
    const width = savedWidth();
    if (width) setWidth(width);
  };
  window.addEventListener("resize", reapplyWidth);
  // Er siden åbnet i et andet modul, har chat-modulet ingen bredde endnu; regn igen, når det vises.
  document.addEventListener("modulechange", (event) => {
    if (event.detail.module === "chat") reapplyWidth();
  });

  $id("artifact-close").addEventListener("click", close);
  $id("artifact-back").addEventListener("click", close);
  $id("artifact-fullscreen").addEventListener("click", () => {
    const stage = body.querySelector(".slide-stage") || body;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else stage.requestFullscreen?.().catch(() => {});
  });
  versionSelect.addEventListener("change", () => open(versionSelect.value));

  // Piletaster bladrer, når panelet (eller fuld skærm) har fokus og man ikke skriver i et felt.
  document.addEventListener("keydown", (event) => {
    if (!app.classList.contains("artifact-open") || current?.type !== "presentation") return;
    if (event.target.closest?.("textarea, input, select")) return;
    if (!document.fullscreenElement && !panel.contains(document.activeElement)) return;
    if (event.key === "ArrowRight" || event.key === "PageDown") showSlide(slideIndex + 1);
    else if (event.key === "ArrowLeft" || event.key === "PageUp") showSlide(slideIndex - 1);
    else return;
    event.preventDefault();
  });

  // --- Header ---

  function renderHeader(artifact) {
    const content = artifact.content || {};
    $id("artifact-type").replaceChildren(typeIcon(artifact.type));
    $id("artifact-title").textContent = artifact.title;
    const label = TYPE_LABELS[artifact.type] || "Artefakt";
    $id("artifact-subtitle").textContent = artifact.type === "presentation" && content.slideCount ? `${label} · ${content.slideCount} slides` : label;

    const versions = versionsOf(rootOf(summary(artifact)));
    $id("artifact-version-wrap").hidden = versions.length < 2;
    versionSelect.replaceChildren(
      ...versions.map((v) => {
        const option = el("option", "", `v${v.version}${v === versions.at(-1) ? " (seneste)" : ""}`);
        option.value = v.id;
        option.selected = v.id === artifact.id;
        return option;
      }),
    );

    const download = $id("artifact-download");
    download.hidden = !content.downloadUrl;
    if (content.downloadUrl) download.href = content.downloadUrl;
  }

  // --- Præsentation: slides som HTML i samme design som PowerPoint-filen ---

  const ROWS_PER_SLIDE = 12; // som i generate_presentation
  const isNumeric = (value) => /^[-+]?[\d.,\s]+\s?(DKK|kr\.?|%)?$/i.test(value) && /\d/.test(value);

  // Samme opdeling som PowerPoint-filen: titelslide, og lange tabeller fortsætter på flere slides.
  function expandSlides(content, createdAt) {
    const company = content.companyName || "G&A Consulting";
    const date = new Intl.DateTimeFormat("da-DK", { dateStyle: "long" }).format(createdAt ? new Date(createdAt) : new Date());
    const pages = [{ kind: "title", title: content.title, byline: `${company} · ${date}` }];
    for (const slide of content.slides || []) {
      const rows = slide.table?.rows || [];
      const count = slide.table ? Math.max(1, Math.ceil(rows.length / ROWS_PER_SLIDE)) : 1;
      for (let page = 0; page < count; page++) {
        pages.push({
          kind: "content",
          title: page === 0 ? slide.title : `${slide.title} (fortsat)`,
          bullets: page === 0 ? slide.bullets || [] : [],
          table: slide.table ? { headers: slide.table.headers, rows: rows.slice(page * ROWS_PER_SLIDE, (page + 1) * ROWS_PER_SLIDE) } : null,
          note: slide.note || "",
        });
      }
    }
    return { pages, company };
  }

  function slideElement(page, number, theme, company) {
    const slide = el("div", `slide slide-kind-${page.kind} slide-theme-${theme}`);
    if (page.kind === "title") {
      slide.append(el("span", "slide-accent"), el("h3", "slide-title", page.title), el("p", "slide-byline", page.byline));
      return slide;
    }
    const inner = el("div", "slide-content");
    inner.append(el("h3", "slide-heading", page.title), el("span", "slide-accent"));
    if (page.bullets.length) {
      const ul = el("ul", "slide-bullets");
      for (const bullet of page.bullets) ul.append(el("li", "", bullet));
      inner.append(ul);
    }
    if (page.table) {
      const table = el("table", "slide-table");
      if (page.table.rows.length > 8) table.classList.add("dense");
      const head = el("tr");
      for (const h of page.table.headers) head.append(el("th", "", h));
      table.append(el("thead"), el("tbody"));
      table.tHead.append(head);
      for (const row of page.table.rows) {
        const tr = el("tr");
        page.table.headers.forEach((_, col) => {
          const cell = el("td", "", row[col] ?? "");
          if (isNumeric(row[col] ?? "")) cell.classList.add("num");
          tr.append(cell);
        });
        table.tBodies[0].append(tr);
      }
      inner.append(table);
    }
    const foot = el("div", "slide-foot");
    foot.append(el("span", "", company), el("span", "", String(number)));
    slide.append(el("span", "slide-topline"), inner, foot);
    return slide;
  }

  let deck = null;

  function renderPresentation(artifact) {
    const content = artifact.content || {};
    const { pages, company } = expandSlides(content, artifact.createdAt);
    const theme = content.theme === "dark" ? "dark" : "light";

    const stage = el("div", "slide-stage");
    const frame = el("div", "slide-frame");
    const prev = el("button", "slide-nav prev");
    prev.type = "button";
    prev.setAttribute("aria-label", "Forrige slide");
    prev.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>';
    const next = el("button", "slide-nav next");
    next.type = "button";
    next.setAttribute("aria-label", "Næste slide");
    next.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18l6-6-6-6"/></svg>';
    const counter = el("span", "slide-counter");
    counter.setAttribute("aria-live", "polite");
    stage.append(frame, prev, next, counter);

    const notes = el("div", "slide-notes");
    const thumbs = el("div", "slide-thumbs");
    thumbs.setAttribute("role", "tablist");
    thumbs.setAttribute("aria-label", "Slides");
    pages.forEach((page, i) => {
      const thumb = el("button", "slide-thumb");
      thumb.type = "button";
      thumb.setAttribute("role", "tab");
      thumb.setAttribute("aria-label", `Slide ${i + 1}: ${page.title}`);
      thumb.append(slideElement(page, i + 1, theme, company), el("span", "slide-thumb-number", String(i + 1)));
      thumb.addEventListener("click", () => showSlide(i));
      thumbs.append(thumb);
    });

    prev.addEventListener("click", () => showSlide(slideIndex - 1));
    next.addEventListener("click", () => showSlide(slideIndex + 1));

    const wrap = el("div", "presentation");
    wrap.append(stage, thumbs, notes);
    body.replaceChildren(wrap);
    deck = { pages, theme, company, frame, prev, next, counter, notes, thumbs };
    slideIndex = 0;
    showSlide(0);
  }

  function showSlide(index) {
    if (!deck) return;
    slideIndex = Math.max(0, Math.min(index, deck.pages.length - 1));
    const page = deck.pages[slideIndex];
    deck.frame.replaceChildren(slideElement(page, slideIndex + 1, deck.theme, deck.company));
    deck.counter.textContent = `${slideIndex + 1} / ${deck.pages.length}`;
    deck.prev.disabled = slideIndex === 0;
    deck.next.disabled = slideIndex === deck.pages.length - 1;
    deck.notes.hidden = !page.note;
    if (page.note) deck.notes.replaceChildren(el("strong", "", "Noter"), el("p", "", page.note));
    [...deck.thumbs.children].forEach((thumb, i) => {
      thumb.classList.toggle("active", i === slideIndex);
      thumb.setAttribute("aria-selected", String(i === slideIndex));
      if (i === slideIndex) thumb.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
  }

  function renderBody(artifact) {
    deck = null;
    if (artifact.type === "presentation") renderPresentation(artifact);
    else body.replaceChildren(el("p", "artifact-empty", "Denne type artefakt kan endnu ikke vises her."));
  }

  // --- Åbn og vis ---

  function show(artifact) {
    current = artifact;
    renderHeader(artifact);
    renderBody(artifact);
    setOpen(true);
    renderList();
  }

  async function open(id) {
    if (cache.has(id)) return show(cache.get(id));
    const token = ++loadToken;
    setOpen(true);
    body.replaceChildren(el("div", "artifact-loading", "Henter…"));
    try {
      const res = await fetch(`/api/artifacts/content/${encodeURIComponent(id)}`);
      if (!res.ok) throw new Error();
      const { artifact } = await res.json();
      cache.set(artifact.id, artifact);
      if (token === loadToken) show(artifact);
    } catch {
      if (token === loadToken) body.replaceChildren(el("p", "artifact-empty", "Artefaktet kunne ikke hentes. Prøv igen."));
    }
  }

  // --- Liste i sidebaren og kort i beskederne ---

  function renderList() {
    const container = $id("artifact-list");
    const roots = [...new Set(list.map(rootOf))];
    container.hidden = roots.length === 0;
    const items = roots.map((rootId) => {
      const latest = latestOf(rootId);
      const button = el("button", "artifact-item");
      button.type = "button";
      const isOpen = app.classList.contains("artifact-open") && current && rootOf(summary(current)) === rootId;
      button.classList.toggle("active", Boolean(isOpen));
      const text = el("span", "artifact-item-text");
      text.append(el("strong", "", latest.title), el("small", "", `${TYPE_LABELS[latest.type] || "Artefakt"} · v${latest.version}`));
      button.append(typeIcon(latest.type), text);
      button.addEventListener("click", () => {
        open(latest.id);
        document.dispatchEvent(new CustomEvent("artifactopen"));
      });
      const li = el("li");
      li.append(button);
      return li;
    });
    $id("artifact-items").replaceChildren(...items);
  }

  // Kort i et chat-svar, der åbner artefaktet i panelet.
  function card(ref) {
    const button = el("button", "artifact-card");
    button.type = "button";
    const text = el("span", "artifact-card-text");
    text.append(el("strong", "", ref.title), el("small", "", `${TYPE_LABELS[ref.type] || "Artefakt"} · v${ref.version} · Klik for at åbne`));
    const chevron = el("span", "artifact-card-open");
    chevron.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 18l6-6-6-6"/></svg>';
    button.append(typeIcon(ref.type), text, chevron);
    button.addEventListener("click", () => open(ref.id));
    return button;
  }

  // Nyt artefakt fra chatten (SSE-event): gem det, vis det i listen og åbn det.
  function add(artifact) {
    cache.set(artifact.id, artifact);
    const item = summary(artifact);
    list = [...list.filter((a) => a.id !== item.id), item];
    show(artifact);
  }

  // Ny samtale eller skift af samtale.
  function reset() {
    list = [];
    current = null;
    deck = null;
    loadToken++;
    listToken++;
    setOpen(false);
    body.replaceChildren();
    renderList();
  }

  async function load(conversationId) {
    const token = ++listToken;
    try {
      const res = await fetch(`/api/artifacts/${encodeURIComponent(conversationId)}`);
      if (!res.ok) return;
      const data = await res.json();
      if (token !== listToken) return;
      list = data.artifacts || [];
      renderList();
    } catch {}
  }

  return { add, open, card, reset, load, close };
})();

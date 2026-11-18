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

  const { el } = UiHelpers;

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
    } catch (err) {
      console.warn("Artefakt: gemt panelbredde kunne ikke læses:", err);
      return null;
    }
  }
  // Siden er zoomet ud på desktop (common.css, --page-zoom): målinger og musens position er i skærmpixels, mens bredden
  // sættes i CSS-pixels, så de deles med zoomen.
  const zoom = () => app.currentCSSZoom || 1;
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
    if (!open) destroyChart();
    app.classList.toggle("artifact-open", open);
    panel.setAttribute("aria-hidden", String(!open));
    if (!open && document.fullscreenElement) document.exitFullscreen().catch((err) => console.warn("Artefakt: fuld skærm kunne ikke lukkes:", err));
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
    const move = (e) => setWidth((right - e.clientX) / zoom());
    const up = () => {
      app.classList.remove("artifact-resizing");
      resizer.removeEventListener("pointermove", move);
      try { localStorage.setItem(WIDTH_KEY, String(panel.getBoundingClientRect().width / zoom())); } catch (err) { console.warn("Artefakt: panelbredde kunne ikke gemmes:", err); }
    };
    resizer.addEventListener("pointermove", move);
    resizer.addEventListener("pointerup", up, { once: true });
    resizer.addEventListener("pointercancel", up, { once: true });
  });
  resizer.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const width = setWidth(panel.getBoundingClientRect().width / zoom() + (event.key === "ArrowLeft" ? 40 : -40));
    try { localStorage.setItem(WIDTH_KEY, String(width)); } catch (err) { console.warn("Artefakt: panelbredde kunne ikke gemmes:", err); }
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
    if (document.fullscreenElement) document.exitFullscreen().catch((err) => console.warn("Artefakt: fuld skærm kunne ikke lukkes:", err));
    else stage.requestFullscreen?.().catch((err) => console.warn("Artefakt: fuld skærm kunne ikke åbnes:", err));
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

  // --- Grafer (Chart.js, indlæses først når en graf vises) ---

  // Chart.js 4.4.7 (dist/chart.umd.js fra npm), serveret lokalt: CSP tillader kun scripts fra egen origin.
  const CHART_JS_URL = "/js/vendor/chart.min.js";
  // Samme farveregel som PowerPoint-filen (chartPalette i presentations/tools.ts): orgens primær- og accentfarve,
  // ellers platformens standard. Modellens farvevalg (dataset.color i ældre præsentationer) ignoreres.
  const CHART_PALETTE = ["#6b9e8a", "#1e3a2f", "#e8dcc8", "#4a7a68", "#2d5a47", "#c4b5a0"];
  // Mørke slides: samme farver, men de lyse først; de mørkeste grønne forsvinder ellers mod baggrunden.
  const CHART_PALETTE_DARK = ["#6b9e8a", "#e8dcc8", "#4a7a68", "#c4b5a0", "#2d5a47", "#1e3a2f"];
  const HEX = /^#?[0-9a-f]{6}$/i;
  // Farver efter slidets tema (ikke appens), så grafen passer til slidet i både lyse og mørke decks.
  const CHART_THEMES = {
    light: { text: "#4a5568", muted: "#a0aec0", grid: "rgba(0, 0, 0, 0.06)", surface: "#ffffff" },
    dark: { text: "#cbd5e1", muted: "#7c8796", grid: "rgba(255, 255, 255, 0.08)", surface: "#111317" },
  };
  const numberFormat = new Intl.NumberFormat("da-DK", { maximumFractionDigits: 2 });
  let chartJs = null;
  let activeChart = null;

  function loadChartJs() {
    chartJs ??= new Promise((resolve, reject) => {
      if (window.Chart) return resolve(window.Chart);
      const script = document.createElement("script");
      script.src = CHART_JS_URL;
      script.onload = () => resolve(window.Chart);
      script.onerror = () => {
        chartJs = null; // næste graf prøver igen
        reject(new Error("Chart.js kunne ikke hentes"));
      };
      document.head.append(script);
    });
    return chartJs;
  }

  // Kun gyldige grafer vises; ellers falder slidet tilbage til punkter/tabel.
  function validChart(chart) {
    if (!chart || !["bar", "line", "pie", "doughnut"].includes(chart.type) || !Array.isArray(chart.labels) || !Array.isArray(chart.datasets)) return null;
    const datasets = chart.datasets.filter((d) => Array.isArray(d?.data) && d.data.every((v) => typeof v === "number" && Number.isFinite(v)));
    return datasets.length ? { ...chart, datasets } : null;
  }

  const orgColor = (name) => {
    const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return HEX.test(value) ? `#${value.replace(/^#/, "").toLowerCase()}` : null;
  };

  // Blander to hex-farver; t = 0 giver a, t = 1 giver b.
  function mix(a, b, t) {
    const channel = (c, i) => parseInt(c.slice(1 + i, 3 + i), 16);
    return `#${[0, 2, 4].map((i) => Math.round(channel(a, i) + (channel(b, i) - channel(a, i)) * t).toString(16).padStart(2, "0")).join("")}`;
  }

  function chartPalette(theme) {
    const base = theme === "dark" ? CHART_PALETTE_DARK : CHART_PALETTE;
    const primary = orgColor("--org-primary");
    const accent = orgColor("--org-accent");
    if (!primary || !accent) {
      const first = theme === "dark" ? accent ?? primary : primary ?? accent;
      return first ? [first, ...base.filter((c) => c !== first)].slice(0, base.length) : base;
    }
    return theme === "dark"
      ? [accent, mix(accent, primary, 0.45), mix(primary, "#ffffff", 0.45), mix(accent, "#000000", 0.3), mix(accent, primary, 0.7), mix(primary, "#ffffff", 0.2)]
      : [primary, mix(primary, accent, 0.5), mix(accent, "#000000", 0.35), mix(primary, "#ffffff", 0.4), accent, mix(primary, accent, 0.25)];
  }

  const isRound = (chart) => chart.type === "pie" || chart.type === "doughnut";
  const seriesColor = (_dataset, i, palette) => palette[i % palette.length];
  const withUnit = (value, unit) => `${numberFormat.format(value)}${unit ? (unit === "%" ? " %" : ` ${unit}`) : ""}`;

  function chartSummary(chart) {
    return chart.datasets.map((d) => `${d.label}: ${chart.labels.map((l, i) => `${l} ${withUnit(d.data[i] ?? 0, chart.unit)}`).join(", ")}`).join(". ");
  }

  function destroyChart() {
    activeChart?.destroy();
    activeChart = null;
  }

  async function mountChart(canvas, chart, theme) {
    let Chart;
    try {
      Chart = await loadChartJs();
    } catch (err) {
      console.warn("Artefakt: grafen kunne ikke vises:", err);
      canvas.replaceWith(el("p", "slide-chart-error", "Grafen kunne ikke vises. Tjek forbindelsen og prøv igen."));
      return;
    }
    // Slidet kan være skiftet, mens Chart.js blev hentet.
    if (!canvas.isConnected) return;
    destroyChart();
    const colors = CHART_THEMES[theme] || CHART_THEMES.light;
    const palette = chartPalette(theme);
    const round = isRound(chart);
    // Skriftstørrelser følger grafens bredde, så de passer både i panelet og i fuld skærm.
    const font = (scale = 1) => (ctx) => ({ family: "Inter, system-ui, sans-serif", size: Math.round(Math.min(16, Math.max(9, (ctx.chart.width / 58) * scale))) });

    const datasets = chart.datasets.map((d, i) => {
      if (round) {
        return { label: d.label, data: d.data, backgroundColor: chart.labels.map((_, j) => palette[j % palette.length]), borderColor: colors.surface, borderWidth: 2, hoverOffset: 6 };
      }
      const color = seriesColor(d, i, palette);
      return chart.type === "line"
        ? { label: d.label, data: d.data, borderColor: color, backgroundColor: color, borderWidth: 2, pointRadius: 4, pointHoverRadius: 6, pointBorderColor: colors.surface, pointBorderWidth: 2, tension: 0.25 }
        : { label: d.label, data: d.data, backgroundColor: color, borderRadius: { topLeft: 4, topRight: 4 }, borderSkipped: "start", maxBarThickness: 72, categoryPercentage: 0.7, barPercentage: chart.datasets.length > 1 ? 0.9 : 0.75 };
    });

    const legendLabels = { color: colors.text, usePointStyle: true, pointStyle: round ? "rectRounded" : chart.type === "line" ? "line" : "rectRounded", boxWidth: 10, boxHeight: 10, padding: 16, font: font() };
    // Cirkeldiagrammer: andelen står i legenden, så den kan læses uden at holde musen over.
    if (round) {
      legendLabels.generateLabels = (c) => {
        const total = c.data.datasets[0].data.reduce((sum, v) => sum + v, 0) || 1;
        return Chart.overrides[c.config.type].plugins.legend.labels.generateLabels(c).map((item) => ({
          ...item,
          text: `${item.text} ${numberFormat.format(Math.round((c.data.datasets[0].data[item.index] / total) * 1000) / 10)} %`,
          fontColor: colors.text,
        }));
      };
    }

    activeChart = new Chart(canvas, {
      type: chart.type,
      data: { labels: chart.labels, datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? false : { duration: 450 },
        layout: { padding: { top: 4 } },
        cutout: chart.type === "doughnut" ? "58%" : undefined,
        interaction: round ? { mode: "nearest", intersect: true } : { mode: "index", intersect: false },
        plugins: {
          legend: { display: round || chart.datasets.length > 1, position: "bottom", labels: legendLabels },
          tooltip: {
            backgroundColor: theme === "dark" ? "#f3f4f6" : "#1a1a2e",
            titleColor: theme === "dark" ? "#111317" : "#ffffff",
            bodyColor: theme === "dark" ? "#111317" : "#ffffff",
            titleFont: { family: "Inter, system-ui, sans-serif", weight: "600" },
            bodyFont: { family: "Inter, system-ui, sans-serif" },
            padding: 10,
            cornerRadius: 8,
            boxPadding: 4,
            callbacks: { label: (ctx) => ` ${round ? ctx.label : ctx.dataset.label}: ${withUnit(ctx.parsed.y ?? ctx.parsed, chart.unit)}` },
          },
        },
        scales: round
          ? {}
          : {
              x: { grid: { display: false }, border: { color: colors.grid }, ticks: { color: colors.text, font: font() } },
              y: {
                beginAtZero: chart.type === "bar",
                grace: chart.type === "line" ? "10%" : 0,
                grid: { color: colors.grid },
                border: { display: false },
                ticks: { color: colors.muted, font: font(0.9), callback: (v) => numberFormat.format(v), maxTicksLimit: 6 },
                title: chart.unit ? { display: true, text: chart.unit, color: colors.muted, font: font(0.9) } : { display: false },
              },
            },
      },
    });
  }

  // Statisk miniature af grafen (SVG eller conic-gradient), så miniaturerne ikke hver får en Chart.js-instans.
  function chartPreview(chart, theme) {
    const palette = chartPalette(theme);
    const wrap = el("div", "slide-chart-preview");
    if (isRound(chart)) {
      const values = chart.datasets[0].data;
      const total = values.reduce((sum, v) => sum + Math.max(0, v), 0) || 1;
      let angle = 0;
      const stops = values.map((v, i) => {
        const start = angle;
        angle += (Math.max(0, v) / total) * 360;
        return `${palette[i % palette.length]} ${start}deg ${angle}deg`;
      });
      const pie = el("span", `chart-preview-pie${chart.type === "doughnut" ? " doughnut" : ""}`);
      pie.style.background = `conic-gradient(${stops.join(", ")})`;
      wrap.append(pie);
      return wrap;
    }
    const W = 100, H = 56;
    const all = chart.datasets.flatMap((d) => d.data);
    const max = Math.max(...all, 0) || 1;
    const min = chart.type === "line" ? Math.min(...all) : 0;
    const y = (v) => H - ((v - min) / (max - min || 1)) * (H - 4);
    const n = chart.labels.length;
    let marks = "";
    chart.datasets.forEach((d, s) => {
      const color = seriesColor(d, s, palette);
      if (chart.type === "line") {
        const points = d.data.map((v, i) => `${(i / Math.max(1, n - 1)) * W},${y(v)}`).join(" ");
        marks += `<polyline points="${points}" fill="none" stroke="${color}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>`;
      } else {
        const slot = W / n;
        const barW = (slot * 0.7) / chart.datasets.length;
        d.data.forEach((v, i) => {
          const x = i * slot + slot * 0.15 + s * barW;
          marks += `<rect x="${x}" y="${y(v)}" width="${Math.max(1, barW - 0.6)}" height="${H - y(v)}" fill="${color}"/>`;
        });
      }
    });
    // Kun tal og validerede hex-farver indgår i markuppen.
    wrap.innerHTML = `<svg viewBox="-2 -2 104 60" preserveAspectRatio="none" aria-hidden="true">${marks}</svg>`;
    return wrap;
  }

  // --- Præsentation: slides som HTML i samme design som PowerPoint-filen ---

  const ROWS_PER_SLIDE = 12; // som i generate_presentation
  const isNumeric = (value) => /^[-+]?[\d.,\s]+\s?(DKK|kr\.?|%)?$/i.test(value) && /\d/.test(value);

  // Samme opdeling som PowerPoint-filen: titelslide, og lange tabeller fortsætter på flere slides.
  function expandSlides(content, createdAt) {
    const company = content.companyName || APP_NAME;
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
          chart: page === 0 ? validChart(slide.chart) : null,
          note: slide.note || "",
        });
      }
    }
    return { pages, company };
  }

  // live: hovedvisningen får et <canvas>, som showSlide giver en Chart.js-graf; miniaturerne en statisk tegning.
  function slideElement(page, number, theme, company, { live = false } = {}) {
    const slide = el("div", `slide slide-kind-${page.kind} slide-theme-${theme}`);
    if (page.kind === "title") {
      slide.append(el("span", "slide-accent"), el("h3", "slide-title", page.title), el("p", "slide-byline", page.byline));
      return slide;
    }
    const inner = el("div", "slide-content");
    inner.append(el("h3", "slide-heading", page.title), el("span", "slide-accent"));
    if (page.chart) {
      // Alene fylder grafen slidet; med punkter står grafen til venstre (60 %) og punkterne til højre.
      const area = el("div", `slide-chart-area${page.bullets.length ? " with-text" : ""}`);
      const box = el("div", "slide-chart");
      if (live) {
        const canvas = el("canvas");
        canvas.setAttribute("role", "img");
        canvas.setAttribute("aria-label", chartSummary(page.chart));
        box.append(canvas);
      } else {
        box.append(chartPreview(page.chart, theme));
      }
      area.append(box);
      if (page.bullets.length) {
        const ul = el("ul", "slide-bullets");
        for (const bullet of page.bullets) ul.append(el("li", "", bullet));
        area.append(ul);
      }
      inner.append(area);
    } else if (page.bullets.length) {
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
    destroyChart();
    deck.frame.replaceChildren(slideElement(page, slideIndex + 1, deck.theme, deck.company, { live: true }));
    if (page.chart) mountChart(deck.frame.querySelector("canvas"), page.chart, deck.theme);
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
    destroyChart();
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
    // Skelet i en slides form: et stort felt og et par linjer.
    const loading = el("div", "artifact-loading");
    loading.setAttribute("aria-busy", "true");
    loading.append(el("span", "skeleton artifact-skeleton-slide"), el("span", "skeleton skeleton-line wide"), el("span", "skeleton skeleton-line short"));
    body.replaceChildren(loading);
    try {
      const res = await fetch(`/api/artifacts/content/${encodeURIComponent(id)}`);
      if (!res.ok) throw new Error();
      const { artifact } = await res.json();
      cache.set(artifact.id, artifact);
      if (token === loadToken) show(artifact);
    } catch (err) {
      console.warn("Artefakt kunne ikke hentes:", err);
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
    destroyChart();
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
    } catch (err) { console.warn("Samtalens artefakter kunne ikke hentes:", err); }
  }

  return { add, open, card, reset, load, close };
})();

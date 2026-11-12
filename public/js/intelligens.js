// Intelligens-modulet: virksomhedens vidensbase med fire faner (Skabeloner, Erfaringstal, Regler, Standarder) og tællere,
// filtre pr. område, søgning og sortering, og en dialog til at tilføje og rette poster (med en vedhæftet fil). Data fra
// /api/intelligence (api/intelligence.ts); filer uploades med DocumentUi (document-ui.js). Faner og bånd følger Godkendelser.
// Navne, beskrivelser og indhold er brugerdata og sættes kun som tekst. navigation.js kalder initIntelligens(section) første
// gang modulet vises.

function initIntelligens(section) {
  const { el, icon, emptyState } = UiHelpers;

  const TABS = [
    {
      key: "skabeloner",
      category: "skabelon",
      label: "Skabeloner",
      singular: "skabelon",
      description: "Alt, I selv har lavet på forhånd: opgaveskabeloner, mails, breve og fakturatekster, som agenterne skal skrive og regne ud fra.",
      empty: "Tilføj jeres tilbudsskabeloner, mailskabeloner og fakturatekster, så agenterne kan bruge dem.",
    },
    {
      key: "erfaringstal",
      category: "erfaringstal",
      label: "Erfaringstal",
      singular: "erfaringstal",
      description: "Jeres egne tal for timer, materialer, priser, underentreprenører og dækningsbidrag. Reglerne bygger på dem.",
      empty: "Tilføj jeres timepriser, materialeforbrug og dækningsbidrag, så agenterne regner ud fra jeres egne tal.",
    },
    {
      key: "regler",
      category: "regel",
      label: "Regler",
      singular: "regel",
      description: "Faste grænser, som AI aldrig må bryde. Reglerne bygger på jeres erfaringstal, så de er skrevet ud fra virkeligheden.",
      empty: "Tilføj forretningsregler som betalingsfrister, godkendelseskrav og andre grænser, agenterne skal overholde.",
    },
    {
      key: "standarder",
      category: "standard",
      label: "Standarder",
      singular: "standard",
      description: "Branchestandarder og vejledninger, fx AB 18 og byggetekniske anvisninger.",
      empty: "Upload branchestandarder som AB 18, byggevejledninger og andre dokumenter, agenterne skal kende.",
    },
  ];
  const CATEGORY_NAMES = { skabelon: "Skabelon", erfaringstal: "Erfaringstal", regel: "Regel", standard: "Standard" };
  const AREA_NAMES = {
    tilbud: "Tilbud",
    mail: "Mail",
    projekt: "Projekt",
    fakturering: "Fakturering",
    timer: "Timer",
    materialer: "Materialer",
    priser: "Priser",
    underentreprenoerer: "Underentreprenører",
    daekningsbidrag: "Dækningsbidrag",
    jura: "Jura",
    byggeteknik: "Byggeteknik",
  };
  // Samme områder som serveren (INTELLIGENCE_AREAS i db/intelligence.ts); erstattes af svaret fra API'et.
  let AREAS = {
    skabelon: ["tilbud", "mail", "projekt", "fakturering"],
    erfaringstal: ["timer", "materialer", "priser", "underentreprenoerer", "daekningsbidrag"],
    regel: ["tilbud", "fakturering", "mail", "projekt"],
    standard: ["jura", "byggeteknik"],
  };
  const SORTS = [
    ["area", "Område"],
    ["name", "Navn"],
    ["updated", "Senest ændret"],
    ["usage", "Mest brugt"],
  ];

  const state = { items: null, counts: null, error: null, tab: "skabeloner", area: "all", search: "", sort: "area" };
  const tabOf = (key) => TABS.find((t) => t.key === key) ?? TABS[0];
  const areaName = (area) => AREA_NAMES[area] ?? area ?? "";

  section.classList.add("module-intelligens");
  section.innerHTML = `
    <header class="topbar module-topbar approvals-topbar">
      <button type="button" class="icon-button menu-button" data-nav-toggle aria-label="Vis menu" aria-controls="sidebar" aria-expanded="false">
        <i data-lucide="menu" aria-hidden="true"></i>
      </button>
    </header>
    <div class="module-scroll approvals-page intelligens-page">
      <div class="approvals-band intelligens-band">
        <div class="approvals-head">
          <div class="approvals-head-text">
            <h1 class="approvals-title">Intelligens</h1>
            <p class="approvals-subtitle">Det, agenterne ved om jeres virksomhed.</p>
          </div>
        </div>
        <div class="approvals-tabbar"><div class="approvals-tabs" role="tablist" aria-label="Kategorier"></div></div>
      </div>
      <div class="approvals-body intelligens-body">
        <p class="intelligens-description"></p>
        <div class="intelligens-toolbar"></div>
        <div class="intelligens-panel" role="tabpanel" id="intelligens-panel"></div>
      </div>
    </div>
    <dialog class="intelligens-dialog" aria-labelledby="intelligens-dialog-title"></dialog>`;
  const head = section.querySelector(".approvals-head");
  const tabsBox = section.querySelector(".approvals-tabs");
  const description = section.querySelector(".intelligens-description");
  const toolbar = section.querySelector(".intelligens-toolbar");
  const panel = section.querySelector("#intelligens-panel");
  const dialog = section.querySelector(".intelligens-dialog");

  async function request(url, options = {}) {
    const res = await fetch(url, options.body ? { ...options, headers: { "Content-Type": "application/json" }, body: JSON.stringify(options.body) } : options);
    if (res.status === 401) {
      window.location.href = "/login";
      throw new Error("Ikke logget ind");
    }
    if (res.status === 204) return null;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Handlingen kunne ikke udføres (${res.status}).`);
    return data;
  }

  // ---------- Bånd: Tilføj og faner ----------

  const add = el("button", "button");
  add.type = "button";
  add.append(icon("plus"), "Tilføj");
  add.addEventListener("click", () => openDialog({ category: tabOf(state.tab).category }));
  head.append(add);

  const tabButtons = new Map(
    TABS.map(({ key, label }) => {
      const tab = el("a", "approvals-tab");
      tab.id = `intelligens-tab-${key}`;
      tab.href = `#intelligens/${key}`;
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-controls", "intelligens-panel");
      const badge = el("span", "approvals-tab-count");
      tab.append(label, badge);
      tabsBox.append(tab);
      return [key, { tab, badge }];
    }),
  );
  tabsBox.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    const index = TABS.findIndex((t) => t.key === state.tab);
    const next = TABS[(index + (event.key === "ArrowRight" ? 1 : -1) + TABS.length) % TABS.length];
    window.location.hash = `intelligens/${next.key}`;
    tabButtons.get(next.key)?.tab.focus();
  });

  function renderTabs() {
    for (const [key, { tab, badge }] of tabButtons) {
      const selected = key === state.tab;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
      const count = state.counts?.[tabOf(key).category];
      badge.textContent = typeof count === "number" ? String(count) : "";
      badge.hidden = typeof count !== "number";
    }
    panel.setAttribute("aria-labelledby", `intelligens-tab-${state.tab}`);
    description.textContent = tabOf(state.tab).description;
  }

  // ---------- Værktøjslinje: søgning, områder og sortering ----------

  const search = el("label", "projects-search intelligens-search");
  const searchInput = el("input");
  searchInput.type = "search";
  searchInput.placeholder = "Søg i navn, beskrivelse og indhold";
  searchInput.setAttribute("aria-label", "Søg");
  searchInput.addEventListener("input", () => {
    state.search = searchInput.value.trim();
    renderPanel();
  });
  search.append(icon("search"), searchInput);
  const pills = el("div", "intelligens-pills");
  pills.setAttribute("role", "group");
  pills.setAttribute("aria-label", "Område");
  const sortSelect = el("select", "phase-sort-select");
  sortSelect.setAttribute("aria-label", "Sortér efter");
  for (const [value, label] of SORTS) {
    const option = el("option", "", label);
    option.value = value;
    sortSelect.append(option);
  }
  sortSelect.addEventListener("change", () => {
    state.sort = sortSelect.value;
    renderPanel();
  });
  const filters = el("div", "intelligens-filters");
  filters.append(pills, sortSelect);
  toolbar.append(search, filters);

  function renderPills() {
    const areas = AREAS[tabOf(state.tab).category];
    if (state.area !== "all" && !areas.includes(state.area)) state.area = "all";
    pills.replaceChildren(
      ...["all", ...areas].map((area) => {
        const pill = el("button", "intelligens-pill", area === "all" ? "Alle" : areaName(area));
        pill.type = "button";
        pill.setAttribute("aria-pressed", String(state.area === area));
        pill.addEventListener("click", () => {
          state.area = area;
          renderPills();
          renderPanel();
        });
        return pill;
      }),
    );
  }

  // ---------- Tabellen ----------

  function visibleItems() {
    const category = tabOf(state.tab).category;
    const term = state.search.toLowerCase();
    const items = state.items.filter(
      (i) => i.category === category && (state.area === "all" || i.area === state.area) && (!term || [i.name, i.description, i.content].some((v) => v?.toLowerCase().includes(term))),
    );
    const byName = (a, b) => a.name.localeCompare(b.name, "da");
    const sorters = {
      area: (a, b) => (AREAS[category].indexOf(a.area) + 1 || 99) - (AREAS[category].indexOf(b.area) + 1 || 99) || byName(a, b),
      name: byName,
      updated: (a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)),
      usage: (a, b) => b.usageCount - a.usageCount || byName(a, b),
    };
    return items.sort(sorters[state.sort] ?? byName);
  }

  const initials = (name) =>
    String(name || "?")
      .split(/[\s@.]+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0].toUpperCase())
      .join("");

  function linkList(label, links) {
    if (!links.length) return null;
    const line = el("span", "intelligens-links");
    line.append(`${label} `);
    links.forEach((link, index) => {
      const a = el("a", "link", link.name);
      a.href = `#intelligens/${TABS.find((t) => t.category === link.category)?.key ?? "skabeloner"}`;
      a.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        const target = state.items.find((i) => i.id === link.id);
        if (target) openDialog(target);
      });
      line.append(a);
      if (index < links.length - 1) line.append(", ");
    });
    return line;
  }

  function nameCell(item) {
    const cell = el("td", "intelligens-name-cell");
    const title = el("button", "intelligens-name", item.name);
    title.type = "button";
    title.addEventListener("click", () => openDialog(item));
    cell.append(title);
    if (item.description) cell.append(el("span", "intelligens-desc", item.description));
    const extra = [
      item.category === "regel" ? linkList("Bygger på:", item.links) : null,
      item.category === "erfaringstal" ? linkList("Bruges i regler:", item.linkedFrom.filter((l) => l.category === "regel")) : null,
    ].filter(Boolean);
    if (item.document) {
      const file = el("a", "intelligens-file");
      file.href = `/api/documents/${encodeURIComponent(item.document.id)}/file`;
      file.target = "_blank";
      file.rel = "noopener";
      file.append(icon("paperclip"), item.document.fileName);
      file.addEventListener("click", (event) => event.stopPropagation());
      extra.push(file);
    }
    cell.append(...extra);
    return cell;
  }

  function table(items) {
    const wrap = el("div", "project-table-wrap");
    const t = el("table", "project-table intelligens-table");
    const headRow = el("tr");
    [["Navn"], ["Område"], ["Ejer"], ["Brugt af agenter", 1]].forEach(([label, numeric]) => headRow.append(el("th", numeric ? "num" : "", label)));
    const thead = el("thead");
    thead.append(headRow);
    const tbody = el("tbody");
    for (const item of items) {
      const tr = el("tr");
      const area = el("td");
      if (item.area) area.append(el("span", "status-pill intelligens-area", areaName(item.area)));
      else area.append(el("span", "intelligens-muted", "–"));
      const owner = el("td");
      const ownerBox = el("span", "phase-manager");
      ownerBox.append(el("span", "avatar small", initials(item.owner)), el("span", "phase-manager-name", item.owner || "System"));
      owner.append(ownerBox);
      tr.append(nameCell(item), area, owner, el("td", "num", `${item.usageCount} ${item.usageCount === 1 ? "gang" : "gange"}`));
      tr.addEventListener("click", (event) => {
        if (!event.target.closest("a, button")) openDialog(item);
      });
      tbody.append(tr);
    }
    t.append(thead, tbody);
    wrap.append(t);
    return wrap;
  }

  function renderPanel() {
    if (state.error) {
      toolbar.hidden = true;
      panel.replaceChildren(emptyState({ icon: "triangle-alert", title: "Intelligens kunne ikke hentes", text: state.error, action: { label: "Prøv igen", icon: "rotate-cw", onClick: load } }));
      return renderIcons();
    }
    if (!state.items) {
      toolbar.hidden = true;
      panel.setAttribute("aria-busy", "true");
      return panel.replaceChildren(...UiHelpers.skeletons(3));
    }
    panel.removeAttribute("aria-busy");
    const tab = tabOf(state.tab);
    const total = state.counts?.[tab.category] ?? 0;
    toolbar.hidden = total === 0;
    if (!total) {
      panel.replaceChildren(
        emptyState({ icon: "sparkles", title: `Ingen ${tab.label.toLowerCase()} endnu`, text: tab.empty, action: { label: "Tilføj", icon: "plus", onClick: () => openDialog({ category: tab.category }) } }),
      );
      return renderIcons();
    }
    const items = visibleItems();
    panel.replaceChildren(items.length ? table(items) : el("p", "project-column-empty", "Ingen poster matcher søgningen eller filteret."));
    renderIcons();
  }

  // ---------- Tilføj og ret (dialog) ----------

  function field(label, control, hint) {
    const box = el("label", "intelligens-field");
    box.append(el("span", "intelligens-field-label", label), control);
    if (hint) box.append(el("span", "intelligens-field-hint", hint));
    return box;
  }

  // item: en eksisterende post (ret) eller { category } (ny).
  function openDialog(item) {
    const editing = Boolean(item.id);
    const draft = { documentId: item.document?.id ?? null, documentName: item.document?.fileName ?? null };
    dialog.replaceChildren();
    const form = el("form", "intelligens-form");
    form.method = "dialog";

    const titleRow = el("div", "intelligens-dialog-head");
    const title = el("h2", "", editing ? `Ret ${CATEGORY_NAMES[item.category].toLowerCase()}` : "Tilføj til Intelligens");
    title.id = "intelligens-dialog-title";
    const close = el("button", "icon-button");
    close.type = "button";
    close.setAttribute("aria-label", "Luk");
    close.append(icon("x"));
    close.addEventListener("click", () => dialog.close());
    titleRow.append(title, close);

    const category = el("select");
    for (const key of Object.keys(CATEGORY_NAMES)) {
      const option = el("option", "", CATEGORY_NAMES[key]);
      option.value = key;
      category.append(option);
    }
    category.value = item.category;
    const name = el("input");
    name.required = true;
    name.maxLength = 200;
    name.value = item.name ?? "";
    const desc = el("input");
    desc.maxLength = 1000;
    desc.value = item.description ?? "";
    const area = el("select");
    const content = el("textarea");
    content.rows = 8;
    content.maxLength = 50000;
    content.value = item.content ?? "";
    content.placeholder = "Indsæt skabelonens tekst, reglen, tallene eller standardens hovedpunkter.";

    function fillAreas() {
      const current = area.value || item.area || "";
      area.replaceChildren(el("option", "", "Intet område"));
      area.firstChild.value = "";
      for (const key of AREAS[category.value]) {
        const option = el("option", "", areaName(key));
        option.value = key;
        area.append(option);
      }
      area.value = AREAS[category.value].includes(current) ? current : "";
    }
    fillAreas();

    // Regler kan bygge på erfaringstal.
    const linksBox = el("fieldset", "intelligens-links-field");
    const selected = new Set(item.links?.map((l) => l.id) ?? []);
    function fillLinks() {
      const numbers = state.items?.filter((i) => i.category === "erfaringstal" && i.id !== item.id) ?? [];
      linksBox.hidden = category.value !== "regel";
      linksBox.replaceChildren(el("legend", "intelligens-field-label", "Bygger på erfaringstal"));
      if (!numbers.length) return linksBox.append(el("span", "intelligens-field-hint", "Der er ingen erfaringstal endnu."));
      for (const number of numbers) {
        const row = el("label", "intelligens-check");
        const box = el("input");
        box.type = "checkbox";
        box.checked = selected.has(number.id);
        box.addEventListener("change", () => (box.checked ? selected.add(number.id) : selected.delete(number.id)));
        row.append(box, number.name);
        linksBox.append(row);
      }
    }
    fillLinks();
    category.addEventListener("change", () => {
      fillAreas();
      fillLinks();
    });

    // Fil: uploades til dokumenterne og kobles til posten.
    const fileBox = el("div", "intelligens-file-field");
    const fileState = el("span", "intelligens-field-hint");
    const renderFile = () => {
      fileState.replaceChildren();
      if (!draft.documentId) return fileState.append("Ingen fil vedhæftet.");
      const remove = el("button", "link intelligens-file-remove", "Fjern");
      remove.type = "button";
      remove.addEventListener("click", () => {
        draft.documentId = null;
        draft.documentName = null;
        renderFile();
      });
      fileState.append(icon("paperclip"), ` ${draft.documentName ?? "Vedhæftet fil"} · `, remove);
      renderIcons();
    };
    const zone = DocumentUi.uploadZone({
      compact: true,
      onUploaded: (doc) => {
        draft.documentId = doc.id;
        draft.documentName = doc.fileName;
        renderFile();
      },
    });
    fileBox.append(el("span", "intelligens-field-label", "Fil (fx en PDF med en standard)"), fileState, zone.element);
    renderFile();

    const status = el("p", "intelligens-status");
    status.setAttribute("role", "alert");
    status.hidden = true;

    const foot = el("div", "intelligens-dialog-foot");
    const cancel = el("button", "button secondary", "Annuller");
    cancel.type = "button";
    cancel.addEventListener("click", () => dialog.close());
    const save = el("button", "button", editing ? "Gem" : "Tilføj");
    save.type = "submit";
    if (editing) {
      const del = el("button", "button danger-ghost", "Slet");
      del.type = "button";
      del.addEventListener("click", async () => {
        if (!window.confirm(`Slet "${item.name}"? Det kan ikke fortrydes.`)) return;
        del.disabled = true;
        try {
          await request(`/api/intelligence/${encodeURIComponent(item.id)}`, { method: "DELETE" });
          dialog.close();
          await load();
        } catch (err) {
          del.disabled = false;
          status.textContent = err.message;
          status.hidden = false;
        }
      });
      foot.append(del);
    }
    foot.append(el("span", "intelligens-spacer"), cancel, save);

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      status.hidden = true;
      save.disabled = true;
      const body = {
        category: category.value,
        name: name.value.trim(),
        description: desc.value.trim() || null,
        area: area.value || null,
        content: content.value.trim() || null,
        links: category.value === "regel" ? [...selected] : [],
        documentId: draft.documentId,
      };
      try {
        await request(editing ? `/api/intelligence/${encodeURIComponent(item.id)}` : "/api/intelligence", { method: editing ? "PUT" : "POST", body });
        dialog.close();
        // Den nye eller rettede post vises på sin kategoris fane.
        const tab = TABS.find((t) => t.category === body.category);
        if (tab && tab.key !== state.tab) window.location.hash = `intelligens/${tab.key}`;
        await load();
      } catch (err) {
        status.textContent = err.message;
        status.hidden = false;
      } finally {
        save.disabled = false;
      }
    });

    const grid = el("div", "intelligens-form-grid");
    grid.append(field("Kategori", category), field("Område", area));
    form.append(titleRow, grid, field("Navn", name), field("Beskrivelse", desc, "Én linje, der står under navnet i tabellen."), field("Indhold", content), linksBox, fileBox, status, foot);
    dialog.append(form);
    renderIcons();
    dialog.showModal();
    name.focus();
  }

  dialog.addEventListener("click", (event) => {
    // Klik på baggrunden lukker.
    if (event.target === dialog) dialog.close();
  });

  // ---------- Data og adresser ----------

  async function load() {
    try {
      const data = await request("/api/intelligence");
      state.items = data.items;
      state.counts = data.counts;
      if (data.areas) AREAS = data.areas;
      state.error = null;
    } catch (err) {
      console.warn("Intelligens kunne ikke hentes:", err);
      state.error = err.message || "Intelligens kunne ikke hentes.";
    }
    renderTabs();
    renderPills();
    renderPanel();
  }

  // #intelligens eller #intelligens/<fane>.
  function route() {
    const [module, tab] = window.location.hash.replace(/^#/, "").split("/");
    if (module !== "intelligens" && module !== "documents") return;
    const next = TABS.some((t) => t.key === tab) ? tab : "skabeloner";
    if (next !== state.tab) {
      state.tab = next;
      state.area = "all";
    }
    renderTabs();
    renderPills();
    renderPanel();
  }

  window.addEventListener("hashchange", route);
  document.addEventListener("modulechange", (event) => {
    if (event.detail.module !== "intelligens") return;
    document.title = `Intelligens · ${APP_NAME}`;
    load();
  });
  route();
}

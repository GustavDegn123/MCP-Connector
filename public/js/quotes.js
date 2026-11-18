// Tilbudssiden (/quotes/:id): ét tilbud i op til fem trin — Gennemgang, Mængder og pris, Underentreprenører, Brev og forbehold,
// Godkend og send — med prisoversigt og kommentarer i en sidebar. Data fra GET /api/quotes/:id (connectors/quotes/quote-page.ts);
// brugerens rettelser gemmes med PUT …/workspace, kommentarer med POST …/comments, og "Send til godkendelse" opretter eller retter
// tilbudsmailen (quote_send) med POST …/submit, så tilbuddet står på Godkendelser > Tilbud. Tilbudstypen (simple, standard,
// enterprise) afgør, hvilke trin der vises. Kundedata, mails og kommentarer er upålidelig tekst og sættes kun som tekst.

(() => {
  const { el, icon, emptyState } = UiHelpers;
  const money = new Intl.NumberFormat("da-DK", { maximumFractionDigits: 0 });
  const decimal = new Intl.NumberFormat("da-DK", { maximumFractionDigits: 2 });
  const kr = (amount) => `kr ${money.format(Math.round(amount))}`;
  const dateFormat = new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short", year: "numeric" });
  const timeFormat = new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const formatDate = (iso) => (iso ? dateFormat.format(new Date(iso)) : null);

  const id = decodeURIComponent(window.location.pathname.split("/").filter(Boolean)[1] || "");
  const content = document.getElementById("quote-content");
  const sidebar = document.getElementById("quote-sidebar");
  const scrim = document.getElementById("quote-sidebar-scrim");
  const page = document.getElementById("quote-page");

  const SECTIONS = {
    review: { label: "Gennemgang", icon: "file-search" },
    pricing: { label: "Mængder og pris", icon: "calculator" },
    subcontractors: { label: "Underentreprenører", icon: "hard-hat" },
    letter: { label: "Brev og forbehold", icon: "mail" },
    approval: { label: "Godkend og send", icon: "send" },
  };
  const QUOTE_TYPES = [
    ["simple", "Simpel", "Mængder og pris, brev og send. Til små opgaver."],
    ["standard", "Standard", "Gennemgang uden AI-fund, mængder, brev og send."],
    ["enterprise", "Entreprise", "Alle fem trin. Til entreprise med kontrakt."],
  ];
  const SECTIONS_OF = {
    simple: ["pricing", "letter", "approval"],
    standard: ["review", "pricing", "letter", "approval"],
    enterprise: ["review", "pricing", "subcontractors", "letter", "approval"],
  };
  const CONTRACTS = ["AB 18", "ABT 18", "AB-Forbruger", "AB Forenklet", "Ingen kontrakt"];
  const CONTRACT_FORMS = [
    ["fixed", "Fast pris"],
    ["time_material", "Regningsarbejde"],
    ["mixed", "Blanding"],
  ];
  const DEFAULT_CATEGORIES = ["Jordarbejde", "Konstruktion", "Vinduer og døre", "Indvendigt", "Underentreprenører", "Byggeplads"];
  const PRIORITIES = { high: ["Høj", "priority-high"], medium: ["Middel", "priority-medium"], low: ["Lav", "priority-low"] };
  const STAGE_TONES = { draft: "", approval: "tone-lead", sent: "tone-active", negotiation: "tone-active", won: "tone-done", lost: "tone-lost" };

  // data: serverens side. local: det, brugeren retter (gemmes med PUT). step: det aktive trin.
  const state = { data: null, local: null, step: null, saving: 0, saveError: null, letterEditing: false, submitting: false, submitError: null, commentError: null, sidebarOpen: false };
  const newId = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`);

  function renderIcons() {
    try { window.lucide?.createIcons({ icons: window.lucide.icons }); } catch (err) { console.warn("Ikoner kunne ikke vises:", err); }
  }

  async function request(url, options = {}) {
    const res = await fetch(url, options.body ? { ...options, headers: { "Content-Type": "application/json" }, body: JSON.stringify(options.body) } : options);
    if (res.status === 401) {
      window.location.href = "/login";
      throw new Error("Ikke logget ind");
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Handlingen kunne ikke udføres (${res.status}).`);
    return data;
  }

  function button(label, className, iconName) {
    const b = el("button", className);
    b.type = "button";
    if (iconName) b.append(icon(iconName));
    b.append(label);
    return b;
  }

  const notSet = () => el("span", "quote-not-set", "Ikke angivet");

  function card(title, { aside, className = "", note } = {}) {
    const box = el("section", `detail-card quote-card ${className}`.trim());
    const head = el("div", "detail-card-head");
    head.append(el("h2", "detail-card-title", title));
    if (aside) {
      const wrap = el("div", "detail-card-aside");
      wrap.append(...[].concat(aside));
      head.append(wrap);
    }
    box.append(head);
    if (note) box.append(el("p", "detail-hint", note));
    return box;
  }

  // ---------- Lokale data og gemning ----------

  function localFrom(data) {
    return {
      quoteType: data.quoteType,
      contract: data.review.contract.contract,
      contractForm: data.review.payment.contractForm,
      milestones: (data.review.payment.milestones ?? []).map((m) => ({ ...m })),
      lines: (data.pricing.lines ?? []).map((l) => ({ ...l })),
      linesFromServer: data.pricing.source,
      riskPercent: data.pricing.riskPercent,
      marginPercent: data.pricing.marginPercent,
      confirmed: data.pricing.confirmed,
      selectedQuestions: new Set((data.review.questions ?? []).filter((q) => q.selected).map((q) => q.id)),
      reservations: data.letter.reservations ? data.letter.reservations.map((r) => ({ ...r })) : null,
      subcontractors: (data.subcontractors.groups ?? []).flatMap((g) => g.suppliers.map((s) => ({ ...s }))),
      letter: data.letter.text,
    };
  }

  const totals = () => {
    const { lines, riskPercent, marginPercent } = state.local;
    const direct = lines.reduce((sum, l) => sum + (Number(l.quantity) || 0) * (Number(l.unitPrice) || 0), 0);
    const risk = (direct * riskPercent) / 100;
    const margin = ((direct + risk) * marginPercent) / 100;
    return { direct, risk, margin, total: direct + risk + margin };
  };

  // Ændringer samles og sendes efter en kort pause, så hvert tastetryk ikke er et kald.
  let pending = {};
  let timer = null;
  let inflight = Promise.resolve();

  function save(patch, { now = false } = {}) {
    Object.assign(pending, patch);
    clearTimeout(timer);
    timer = setTimeout(flush, now ? 0 : 700);
    renderSaveStatus();
  }

  function flush() {
    clearTimeout(timer);
    if (!Object.keys(pending).length) return inflight;
    const body = pending;
    pending = {};
    state.saving += 1;
    renderSaveStatus();
    inflight = inflight
      .then(() => request(`/api/quotes/${encodeURIComponent(id)}/workspace`, { method: "PUT", body }))
      .then((data) => {
        state.saveError = null;
        // Serveren afgør bekræftelsen (rettede poster skal bekræftes igen) og stempler hvem og hvornår.
        state.data = data;
        state.local.confirmed = data.pricing.confirmed;
        state.local.linesFromServer = data.pricing.source;
      })
      .catch((err) => {
        state.saveError = err.message;
      })
      .finally(() => {
        state.saving -= 1;
        renderSaveStatus();
        renderSidebar();
        if (state.step === "approval") renderStep();
        if (state.step === "pricing") renderConfirmBar();
      });
    return inflight;
  }

  window.addEventListener("beforeunload", (event) => {
    if (Object.keys(pending).length || state.saving) {
      flush();
      event.preventDefault();
    }
  });

  const linesPayload = () =>
    state.local.lines.map((l) => ({
      id: l.id,
      category: l.category.trim() || "Øvrigt",
      description: l.description.trim() || "Post uden navn",
      quantity: Math.max(0, Number(l.quantity) || 0),
      unit: (l.unit || "").trim().slice(0, 30),
      unitPrice: Math.max(0, Number(l.unitPrice) || 0),
      basis: l.basis?.trim() || null,
      source: l.source ?? null,
    }));

  function linesChanged() {
    state.local.confirmed = null;
    state.local.linesFromServer = "workspace";
    save({ lines: linesPayload() });
    renderSidebar();
    renderConfirmBar();
  }

  let saveStatusEl = null;
  function renderSaveStatus() {
    if (!saveStatusEl) return;
    saveStatusEl.className = "quote-save-status";
    if (state.saveError) {
      saveStatusEl.classList.add("error");
      saveStatusEl.textContent = `Ikke gemt: ${state.saveError}`;
    } else if (state.saving || Object.keys(pending).length) {
      saveStatusEl.textContent = "Gemmer…";
    } else {
      saveStatusEl.textContent = state.data?.updatedAt ? `Gemt ${timeFormat.format(new Date(state.data.updatedAt))}` : "";
    }
  }

  // ---------- Hoved og trin ----------

  function sections() {
    return SECTIONS_OF[state.local.quoteType] ?? SECTIONS_OF.enterprise;
  }

  function header() {
    const { header: h, erp } = state.data;
    const head = el("header", "detail-head quote-head");
    const titles = el("div", "detail-titles");
    const number = h.number ?? (h.version ? `v${h.version}` : null);
    titles.append(el("p", "quote-eyebrow", [number, h.customer ?? "Ukendt kunde"].filter(Boolean).join(" · ")));
    titles.append(el("h1", "detail-title", h.title));
    if (h.description && h.description !== h.title) titles.append(el("p", "quote-description", h.description));
    const meta = el("div", "detail-meta");
    meta.append(el("span", `status-pill ${STAGE_TONES[h.stage.key] ?? ""}`, h.stage.label));
    if (h.createdAt) meta.append(el("span", "", `Oprettet ${formatDate(h.createdAt)}`));
    if (h.byAgent) meta.append(el("span", "", "Salgsagent"));
    if (erp) meta.append(el("span", "", `${erp.system} ${erp.caseNumber ?? erp.caseId}`));
    if (h.projectId) {
      const link = el("a", "link", "Se projekt →");
      link.href = `/chat#projects/${encodeURIComponent(h.projectId)}`;
      const wrap = el("span");
      wrap.append(link);
      meta.append(wrap);
    }
    titles.append(meta);

    const aside = el("div", "quote-head-aside");
    const typeLabel = el("label", "quote-type");
    typeLabel.append(el("span", "", "Tilbudstype"));
    const select = el("select");
    for (const [key, label, hint] of QUOTE_TYPES) {
      const option = el("option", "", label);
      option.value = key;
      option.title = hint;
      select.append(option);
    }
    select.value = state.local.quoteType;
    select.addEventListener("change", () => {
      state.local.quoteType = select.value;
      save({ quoteType: select.value }, { now: true });
      if (!sections().includes(state.step)) state.step = sections()[0];
      render();
    });
    typeLabel.append(select);
    saveStatusEl = el("span", "quote-save-status");
    const toggle = button("Prisoversigt", "button secondary small quote-sidebar-toggle", "panel-right");
    toggle.setAttribute("aria-controls", "quote-sidebar");
    toggle.setAttribute("aria-expanded", String(state.sidebarOpen));
    toggle.addEventListener("click", () => setSidebar(!state.sidebarOpen));
    aside.append(typeLabel, saveStatusEl, toggle);
    head.append(titles, aside);
    renderSaveStatus();
    return head;
  }

  function stepper() {
    const nav = el("nav", "quote-steps");
    nav.setAttribute("aria-label", "Tilbuddets trin");
    const list = el("ol");
    sections().forEach((key, i) => {
      const li = el("li");
      const b = el("button", "quote-step");
      b.type = "button";
      if (key === state.step) b.setAttribute("aria-current", "step");
      b.append(el("span", "quote-step-number", String(i + 1)), el("span", "quote-step-label", SECTIONS[key].label));
      b.addEventListener("click", () => goTo(key));
      li.append(b);
      list.append(li);
    });
    nav.append(list);
    return nav;
  }

  function goTo(key) {
    state.step = key;
    const url = new URL(window.location.href);
    url.hash = key;
    history.replaceState(null, "", url);
    render();
    document.getElementById("quote-main")?.scrollTo?.({ top: 0 });
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function stepFooter() {
    const list = sections();
    const i = list.indexOf(state.step);
    const foot = el("div", "quote-step-foot");
    if (i > 0) {
      const back = button("Tilbage", "button secondary", "arrow-left");
      back.addEventListener("click", () => goTo(list[i - 1]));
      foot.append(back);
    } else foot.append(el("span"));
    if (i < list.length - 1) {
      const next = button(`Næste: ${SECTIONS[list[i + 1]].label}`, "button");
      next.append(icon("arrow-right"));
      next.addEventListener("click", () => goTo(list[i + 1]));
      foot.append(next);
    }
    return foot;
  }

  // ---------- 1. Gennemgang ----------

  function reviewSection() {
    const { review } = state.data;
    const wrap = el("div", "quote-section");
    const enterprise = state.local.quoteType === "enterprise";

    // Kontraktoplysninger
    const info = card("Kontraktoplysninger");
    const grid = el("dl", "quote-facts");
    const contractSelect = el("select", "quote-inline-select");
    contractSelect.append(Object.assign(el("option", "", "Ikke angivet"), { value: "" }));
    for (const c of CONTRACTS) contractSelect.append(Object.assign(el("option", "", c), { value: c }));
    if (state.local.contract && !CONTRACTS.includes(state.local.contract)) contractSelect.append(Object.assign(el("option", "", state.local.contract), { value: state.local.contract }));
    contractSelect.value = state.local.contract ?? "";
    contractSelect.setAttribute("aria-label", "Kontrakt");
    contractSelect.classList.toggle("empty", !state.local.contract);
    contractSelect.addEventListener("change", () => {
      state.local.contract = contractSelect.value || null;
      contractSelect.classList.toggle("empty", !state.local.contract);
      save({ contract: state.local.contract }, { now: true });
    });
    const contact = review.contract.contact;
    const contactDd = el("dd");
    if (contact) {
      contactDd.append(el("span", "quote-fact-main", contact.name ?? contact.email));
      for (const extra of [contact.name ? contact.email : null, contact.phone].filter(Boolean)) contactDd.append(el("span", "quote-fact-sub", extra));
    } else contactDd.append(notSet());
    const addressDd = el("dd");
    addressDd.append(review.contract.address ? el("span", "quote-fact-main", review.contract.address) : notSet());
    const contractDd = el("dd");
    contractDd.append(contractSelect);
    grid.append(
      wrapFact("Kontrakt", contractDd),
      wrapFact("Bygherrekontakt", contactDd),
      wrapFact("Adresse", addressDd),
    );
    info.append(grid);
    if (review.requirements) {
      const req = el("p", "detail-hint");
      req.textContent = `Særlige krav fra henvendelsen: ${review.requirements.join(", ")}`;
      info.append(req);
    }
    wrap.append(info);

    wrap.append(paymentCard());

    if (enterprise) {
      wrap.append(findingsCard(review.findings), questionsCard(review.questions));
    }
    wrap.append(correspondenceCard(review.correspondence));
    return wrap;
  }

  function wrapFact(label, dd) {
    const box = el("div", "quote-fact");
    box.append(el("dt", "", label), dd);
    return box;
  }

  function paymentCard() {
    const box = card("Kontraktform og betalingsplan", { note: "Registreres på tilbuddet, så Faktureringsagenten kan følge den." });
    const radios = el("div", "quote-radios");
    radios.setAttribute("role", "radiogroup");
    radios.setAttribute("aria-label", "Kontraktform");
    for (const [key, label] of CONTRACT_FORMS) {
      const option = el("label", "quote-radio");
      const input = el("input");
      input.type = "radio";
      input.name = "contract-form";
      input.value = key;
      input.checked = state.local.contractForm === key;
      input.addEventListener("change", () => {
        state.local.contractForm = key;
        save({ contractForm: key }, { now: true });
      });
      option.append(input, el("span", "", label));
      radios.append(option);
    }
    box.append(radios);

    const list = el("div", "quote-milestones");
    const total = totals().total;
    const renderList = () => {
      list.replaceChildren();
      if (!state.local.milestones.length) {
        list.append(emptyState({ icon: "calendar-range", title: "Ingen betalingsplan", text: "Tilføj betalingsplan når tilbuddet er klar.", compact: true }));
        return;
      }
      const table = el("table", "detail-table quote-milestone-table");
      const head = el("thead");
      const hr = el("tr");
      for (const h of ["Fase", "Procent", "Beløb", ""]) hr.append(el("th", "", h));
      head.append(hr);
      const body = el("tbody");
      for (const m of state.local.milestones) {
        const tr = el("tr");
        const phase = el("input", "quote-input");
        phase.value = m.phase;
        phase.placeholder = "Fx Opstart";
        phase.setAttribute("aria-label", "Fase");
        phase.addEventListener("input", () => {
          m.phase = phase.value;
          saveMilestones();
        });
        const pct = numberInput(m.percent, { min: 0, max: 100, step: 1, label: "Procent" });
        const amount = el("td", "num", kr((total * m.percent) / 100));
        pct.addEventListener("input", () => {
          m.percent = Math.min(100, Math.max(0, Number(pct.value) || 0));
          amount.textContent = kr((totals().total * m.percent) / 100);
          updateSum();
          saveMilestones();
        });
        const remove = button("", "icon-button", "trash-2");
        remove.setAttribute("aria-label", "Fjern milepæl");
        remove.addEventListener("click", () => {
          state.local.milestones = state.local.milestones.filter((x) => x !== m);
          saveMilestones();
          renderList();
          renderIcons();
        });
        const tdPhase = el("td");
        tdPhase.append(phase);
        const tdPct = el("td", "num");
        tdPct.append(pct, el("span", "quote-unit", "%"));
        const tdRemove = el("td");
        tdRemove.append(remove);
        tr.append(tdPhase, tdPct, amount, tdRemove);
        body.append(tr);
      }
      table.append(head, body);
      const tableWrap = el("div", "detail-table-wrap");
      tableWrap.append(table);
      const sumLine = el("p", "detail-hint quote-milestone-sum");
      const updateSum = () => {
        const sum = state.local.milestones.reduce((s, m) => s + (Number(m.percent) || 0), 0);
        sumLine.textContent = `I alt ${decimal.format(sum)} %${Math.abs(sum - 100) > 0.001 ? " — betalingsplanen bør summe til 100 %" : ""}`;
        sumLine.classList.toggle("warn", Math.abs(sum - 100) > 0.001);
      };
      updateSum();
      list.append(tableWrap, sumLine);
    };
    const saveMilestones = () => save({ milestones: state.local.milestones.filter((m) => m.phase.trim()).map((m) => ({ id: m.id, phase: m.phase.trim(), percent: Number(m.percent) || 0 })) });
    renderList();
    const add = button("Tilføj milepæl", "button secondary small", "plus");
    add.addEventListener("click", () => {
      state.local.milestones.push({ id: newId(), phase: "", percent: 0 });
      renderList();
      renderIcons();
      list.querySelector("tbody tr:last-child input")?.focus();
    });
    box.append(list, add);
    return box;
  }

  function findingsCard(findings) {
    const box = card("Fund", { aside: findings ? el("span", "detail-count", String(findings.length)) : null, note: findings ? "AI'ens analyse af kontrakten og udbudsmaterialet." : null });
    if (!findings) {
      box.append(emptyState({ icon: "scan-search", title: "Ingen fund", text: "Ingen kontrakt eller udbudsmateriale analyseret endnu.", compact: true }));
      return box;
    }
    const list = el("ul", "quote-findings");
    for (const f of findings) {
      const [label, cls] = PRIORITIES[f.priority] ?? PRIORITIES.low;
      const item = el("li", "quote-finding");
      const top = el("div", "quote-finding-top");
      top.append(el("span", "quote-finding-title", f.title), el("span", `quote-priority ${cls}`, label));
      item.append(top, el("p", "quote-finding-text", f.description));
      if (f.source) {
        const ref = [f.source.document, f.source.section, f.source.page ? `s. ${f.source.page}` : null].filter(Boolean).join(" · ");
        const src = button(ref, "quote-source", "file-text");
        src.title = "Kildehenvisning";
        item.append(src);
      }
      list.append(item);
    }
    box.append(list);
    return box;
  }

  function questionsCard(questions) {
    const box = card("Spørgsmål til kunden", { note: questions ? "Valgte spørgsmål kan tages med i tilbudsbrevet eller sendes separat." : null });
    if (!questions) {
      box.append(emptyState({ icon: "message-circle-question", title: "Ingen spørgsmål", text: "Ingen spørgsmål genereret.", compact: true }));
      return box;
    }
    const list = el("ul", "quote-questions");
    for (const q of questions) {
      const item = el("li", "quote-question");
      item.append(el("p", "", q.text));
      const toggle = el("button", "button secondary small");
      toggle.type = "button";
      const paint = () => {
        const added = state.local.selectedQuestions.has(q.id);
        toggle.replaceChildren(icon(added ? "check" : "plus"), added ? "Tilføjet" : "Føj til listen");
        toggle.classList.toggle("is-on", added);
        toggle.setAttribute("aria-pressed", String(added));
        renderIcons();
      };
      toggle.addEventListener("click", () => {
        const set = state.local.selectedQuestions;
        set.has(q.id) ? set.delete(q.id) : set.add(q.id);
        save({ selectedQuestions: [...set] }, { now: true });
        paint();
      });
      paint();
      item.append(toggle);
      list.append(item);
    }
    box.append(list);
    return box;
  }

  function correspondenceCard(mails) {
    const box = card("Korrespondance", { aside: mails ? el("span", "detail-count", String(mails.length)) : null });
    if (!mails) {
      box.append(el("p", "detail-muted", "Ingen mails knyttet til tilbuddet endnu."));
      return box;
    }
    const list = el("ul", "quote-mails");
    for (const m of mails) {
      const item = el("li", `quote-mail ${m.direction}`);
      const details = el("details");
      const summary = el("summary");
      summary.append(icon(m.direction === "in" ? "arrow-down-left" : "arrow-up-right"));
      summary.append(el("span", "quote-mail-subject", m.subject || "(intet emne)"));
      summary.append(el("span", "quote-mail-meta", `${m.direction === "in" ? `Fra ${m.from ?? "kunden"}` : `Til ${m.to ?? "kunden"}`} · ${timeFormat.format(new Date(m.at))}`));
      details.append(summary);
      if (m.preview) details.append(el("p", "quote-mail-body", m.preview));
      item.append(details);
      list.append(item);
    }
    box.append(list);
    return box;
  }

  // ---------- 2. Mængder og pris ----------

  function numberInput(value, { min = 0, max, step = "any", label }) {
    const input = el("input", "quote-input num");
    input.type = "number";
    input.min = String(min);
    if (max !== undefined) input.max = String(max);
    input.step = String(step);
    input.inputMode = "decimal";
    input.value = String(value ?? 0);
    if (label) input.setAttribute("aria-label", label);
    return input;
  }

  let confirmBar = null;
  function renderConfirmBar() {
    if (!confirmBar) return;
    confirmBar.replaceChildren();
    const confirmed = state.local.confirmed;
    const has = state.local.lines.length > 0;
    const text = el("div", "quote-confirm-text");
    if (confirmed) {
      text.append(icon("circle-check", "ok"), el("span", "", `Mængderne er bekræftet${confirmed.by ? ` af ${confirmed.by}` : ""}${confirmed.at ? ` ${timeFormat.format(new Date(confirmed.at))}` : ""}.`));
    } else {
      text.append(icon("circle-alert"), el("span", "", has ? "Gennemgå posterne, og bekræft mængderne, før tilbuddet sendes til godkendelse." : "Tilføj poster, før mængderne kan bekræftes."));
    }
    const b = confirmed ? button("Fortryd bekræftelse", "button secondary small", "undo-2") : button("Bekræft mængder", "button small", "check");
    b.disabled = !has;
    b.addEventListener("click", () => {
      state.local.confirmed = confirmed ? null : { at: new Date().toISOString(), by: null };
      // Posterne gemmes med, så serveren bekræfter præcis det, brugeren ser.
      save({ lines: linesPayload(), quantitiesConfirmed: !confirmed }, { now: true });
      renderConfirmBar();
    });
    confirmBar.classList.toggle("confirmed", Boolean(confirmed));
    confirmBar.append(text, b);
    renderIcons();
  }

  function pricingSection() {
    const wrap = el("div", "quote-section");
    confirmBar = el("div", "quote-confirm");
    wrap.append(confirmBar);
    renderConfirmBar();

    const source = state.local.linesFromServer;
    const box = card("Poster", {
      note: source === "agent" ? "Posterne er salgsagentens tilbudslinjer. Ret antal og enhedspris, eller tilføj poster." : null,
    });
    const body = el("div");
    box.append(body);

    const renderTable = () => {
      body.replaceChildren();
      const lines = state.local.lines;
      if (!lines.length) {
        body.append(emptyState({ icon: "calculator", title: "Ingen poster", text: "Agenten har ikke beregnet mængder endnu. Kør salgsagenten eller tilføj poster manuelt." }));
        return;
      }
      const categories = [...new Set(lines.map((l) => l.category))];
      const table = el("table", "detail-table quote-lines");
      const thead = el("thead");
      const hr = el("tr");
      for (const [h, cls] of [["Post", ""], ["Antal", "num"], ["Enhed", ""], ["Enhedspris", "num"], ["I alt", "num"], ["Grundlag", ""], ["", ""]]) hr.append(el("th", cls, h));
      thead.append(hr);
      table.append(thead);
      for (const category of categories) {
        const tbody = el("tbody");
        const catRow = el("tr", "quote-category");
        const catCell = el("td", "", category);
        catCell.colSpan = 7;
        catRow.append(catCell);
        tbody.append(catRow);
        for (const line of lines.filter((l) => l.category === category)) tbody.append(...lineRows(line, renderTable));
        table.append(tbody);
      }
      const tableWrap = el("div", "detail-table-wrap");
      tableWrap.append(table);
      body.append(tableWrap);
    };
    renderTable();

    box.append(addLineForm(renderTable));
    wrap.append(box, markupCard());
    return wrap;
  }

  // --- Prisgrundlag pr. post. Kun internt: kunden får PDF og mail med postens tekst og pris, aldrig grundlaget. ---
  const SOURCE_TYPES = {
    pricelist: { icon: "📋", label: "Prisliste" },
    historical: { icon: "📊", label: "Tidligere sager" },
    ai_estimate: { icon: "🤖", label: "AI-estimat" },
    manual: { icon: "✏️", label: "Manuel" },
  };
  const CONFIDENCE = { high: "Høj sikkerhed", medium: "Middel sikkerhed", low: "Lav sikkerhed" };

  // Hvor kilden kan åbnes. Prisregler har endnu ingen egen side, så de vises uden link.
  function sourceHref(reference) {
    if (reference?.kind === "project") return `/chat#projects/${encodeURIComponent(reference.id)}`;
    if (reference?.kind === "intelligence_item") return "/chat#intelligens/erfaringstal";
    return null;
  }

  // Retter brugeren antal eller pris, er prisen brugerens egen; det oprindelige grundlag står stadig i begrundelsen.
  function manualSource(previous) {
    const before = previous && previous.type !== "manual" ? ` Oprindeligt: ${SOURCE_TYPES[previous.type]?.label ?? previous.type}${previous.reasoning ? ` – ${previous.reasoning}` : ""}` : "";
    return { type: "manual", reference: null, reasoning: `Rettet på tilbudssiden.${before}`.slice(0, 1000), confidence: null };
  }

  function confidenceBadge(confidence) {
    const badge = el("span", `quote-confidence ${confidence}`);
    badge.append(el("span", "quote-confidence-dot"), el("span", "", CONFIDENCE[confidence]));
    return badge;
  }

  // Grundlag-cellen (ikon, kort navn, sikkerhed som farveprik) og en udfoldelig række med begrundelse og kilde.
  function sourceCells(line, colSpan) {
    const cell = el("td", "quote-basis");
    const detailRow = el("tr", "quote-source-row");
    detailRow.hidden = true;
    const detail = el("td");
    detail.colSpan = colSpan;
    detailRow.append(detail);
    const detailId = `quote-source-${line.id}`;
    detail.id = detailId;

    const render = () => {
      const source = line.source;
      cell.replaceChildren();
      detail.replaceChildren();
      if (!source) {
        cell.textContent = line.basis ?? "—";
        detailRow.hidden = true;
        return;
      }
      const type = SOURCE_TYPES[source.type] ?? { icon: "•", label: source.type };
      const toggle = el("button", "quote-source-toggle");
      toggle.type = "button";
      toggle.setAttribute("aria-expanded", String(!detailRow.hidden));
      toggle.setAttribute("aria-controls", detailId);
      toggle.title = "Vis prisgrundlag";
      toggle.append(el("span", "quote-source-icon", type.icon), el("span", "quote-source-label", source.reference?.label ?? type.label));
      if (source.confidence) {
        const dot = el("span", `quote-confidence-dot ${source.confidence}`);
        dot.title = CONFIDENCE[source.confidence];
        dot.setAttribute("aria-label", CONFIDENCE[source.confidence]);
        toggle.append(dot);
      }
      toggle.addEventListener("click", () => {
        detailRow.hidden = !detailRow.hidden;
        toggle.setAttribute("aria-expanded", String(!detailRow.hidden));
      });
      cell.append(toggle);

      const box = el("div", "quote-price-source");
      const head = el("div", "quote-source-head");
      head.append(el("span", "quote-source-title", `${type.icon} Prisgrundlag: ${type.label}`));
      if (source.confidence) head.append(confidenceBadge(source.confidence));
      box.append(head);
      if (source.reasoning) box.append(el("p", "quote-source-reasoning", source.reasoning));
      if (source.reference) {
        const ref = el("p", "quote-source-ref", "Kilde: ");
        const href = sourceHref(source.reference);
        if (href) {
          const link = el("a", "", source.reference.label);
          link.href = href;
          ref.append(link);
        } else {
          ref.append(el("span", "", source.reference.label));
        }
        box.append(ref);
      }
      detail.append(box);
    };
    render();
    return { cell, detailRow, render };
  }

  function lineRows(line, rerender) {
    const tr = el("tr");
    const desc = el("input", "quote-input");
    desc.value = line.description;
    desc.setAttribute("aria-label", "Post");
    desc.addEventListener("input", () => {
      line.description = desc.value;
      linesChanged();
    });
    const qty = numberInput(line.quantity, { label: `Antal, ${line.description}` });
    const unit = el("input", "quote-input unit");
    unit.value = line.unit;
    unit.maxLength = 30;
    unit.setAttribute("aria-label", "Enhed");
    const price = numberInput(line.unitPrice, { label: `Enhedspris, ${line.description}` });
    const total = el("td", "num quote-line-total", kr((Number(line.quantity) || 0) * (Number(line.unitPrice) || 0)));
    const update = () => {
      const quantity = Math.max(0, Number(qty.value) || 0);
      const unitPrice = Math.max(0, Number(price.value) || 0);
      if ((quantity !== line.quantity || unitPrice !== line.unitPrice) && line.source?.type !== "manual") {
        line.source = manualSource(line.source);
        line.basis = "Manuel";
        source.render();
      }
      line.quantity = quantity;
      line.unitPrice = unitPrice;
      line.unit = unit.value;
      total.textContent = kr(line.quantity * line.unitPrice);
      linesChanged();
    };
    qty.addEventListener("input", update);
    price.addEventListener("input", update);
    unit.addEventListener("input", update);
    const source = sourceCells(line, 7);
    const remove = button("", "icon-button", "trash-2");
    remove.setAttribute("aria-label", `Fjern ${line.description}`);
    remove.addEventListener("click", () => {
      state.local.lines = state.local.lines.filter((l) => l !== line);
      linesChanged();
      rerender();
      renderIcons();
    });
    const cells = [
      [desc, "title-cell"],
      [qty, "num"],
      [unit, ""],
      [price, "num"],
    ];
    for (const [node, cls] of cells) {
      const td = el("td", cls);
      td.append(node);
      tr.append(td);
    }
    const tdRemove = el("td");
    tdRemove.append(remove);
    tr.append(total, source.cell, tdRemove);
    return [tr, source.detailRow];
  }

  function addLineForm(rerender) {
    const form = el("form", "quote-add-line");
    const listId = "quote-categories";
    const datalist = el("datalist");
    datalist.id = listId;
    for (const c of new Set([...state.local.lines.map((l) => l.category), ...DEFAULT_CATEGORIES])) datalist.append(Object.assign(el("option"), { value: c }));
    const category = el("input", "quote-input");
    category.setAttribute("list", listId);
    category.placeholder = "Kategori";
    category.required = true;
    category.setAttribute("aria-label", "Kategori");
    const desc = el("input", "quote-input");
    desc.placeholder = "Post, fx Stillads";
    desc.required = true;
    desc.setAttribute("aria-label", "Post");
    const submit = el("button", "button secondary small");
    submit.type = "submit";
    submit.append(icon("plus"), "Tilføj post");
    form.append(datalist, category, desc, submit);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      state.local.lines.push({
        id: newId(),
        category: category.value.trim(),
        description: desc.value.trim(),
        quantity: 1,
        unit: "stk",
        unitPrice: 0,
        basis: "Manuel",
        source: { type: "manual", reference: null, reasoning: "Tilføjet på tilbudssiden.", confidence: null },
      });
      linesChanged();
      desc.value = "";
      rerender();
      renderIcons();
    });
    return form;
  }

  function markupCard() {
    const box = card("Risikotillæg og avance", { note: "Avance er en politik, ikke AI. Reglen står under Intelligens → Regler og bygger på jeres erfaringstal." });
    const rule = state.data.pricing.rule;
    if (rule?.includedInAgentPrices) {
      box.append(el("p", "detail-hint", `Agentens priser er beregnet ud fra prisreglen for ${rule.projectType} og indeholder allerede ${decimal.format(rule.marginPct * 100)} % avance.`));
    }
    const grid = el("div", "quote-markup");
    for (const [key, label] of [["riskPercent", "Risikotillæg"], ["marginPercent", "Avance"]]) {
      const row = el("div", "quote-markup-row");
      const name = el("label", "quote-markup-label", label);
      const slider = el("input", "quote-slider");
      slider.type = "range";
      slider.min = "0";
      slider.max = "30";
      slider.step = "0.5";
      slider.value = String(state.local[key]);
      slider.id = `quote-${key}`;
      name.htmlFor = slider.id;
      const field = numberInput(state.local[key], { min: 0, max: 100, step: 0.5, label: `${label} i procent` });
      const amount = el("span", "quote-markup-amount");
      const paint = () => {
        const t = totals();
        amount.textContent = kr(key === "riskPercent" ? t.risk : t.margin);
      };
      const set = (value) => {
        state.local[key] = Math.min(100, Math.max(0, Number(value) || 0));
        slider.value = String(Math.min(30, state.local[key]));
        if (document.activeElement !== field) field.value = String(state.local[key]);
        paint();
        renderSidebar();
        save({ [key]: state.local[key] });
      };
      slider.addEventListener("input", () => set(slider.value));
      field.addEventListener("input", () => set(field.value));
      paint();
      const pct = el("span", "quote-markup-field");
      pct.append(field, el("span", "quote-unit", "%"));
      row.append(name, slider, pct, amount);
      grid.append(row);
    }
    box.append(grid);
    return box;
  }

  // ---------- 3. Underentreprenører ----------

  function subcontractorsSection() {
    const wrap = el("div", "quote-section");
    const { lines } = state.data.subcontractors;
    const fromLines = state.local.lines.filter((l) => /underentrepren/i.test(l.category));
    const groups = new Map();
    for (const s of state.local.subcontractors) groups.set(s.trade, [...(groups.get(s.trade) ?? []), s]);

    if (!groups.size && !fromLines.length && !lines) {
      const box = card("Underentreprenører");
      box.append(emptyState({ icon: "hard-hat", title: "Ingen underentreprenører", text: "Ingen underentreprenør-poster endnu. Tilføj dem under Mængder og pris, eller lad agenten finde leverandører." }));
      box.append(supplierForm());
      wrap.append(box);
      return wrap;
    }
    for (const [trade, suppliers] of groups) {
      const box = card(trade, { aside: el("span", "detail-count", String(suppliers.length)) });
      const list = el("ul", "quote-suppliers");
      for (const s of suppliers) list.append(supplierItem(s));
      box.append(list);
      wrap.append(box);
    }
    if (fromLines.length) {
      const box = card("Poster under Underentreprenører", { note: "Fra Mængder og pris." });
      const list = el("ul", "quote-suppliers");
      for (const l of fromLines) {
        const item = el("li", "quote-supplier");
        const top = el("div", "quote-supplier-top");
        top.append(el("span", "quote-supplier-name", l.description), el("span", "quote-supplier-price", kr(l.quantity * l.unitPrice)));
        item.append(top);
        if (l.basis) item.append(el("p", "detail-hint", `${l.source ? `${SOURCE_TYPES[l.source.type]?.icon ?? ""} ` : ""}${l.basis}`));
        list.append(item);
      }
      box.append(list);
      wrap.append(box);
    }
    const add = card("Tilføj leverandør");
    add.append(supplierForm());
    wrap.append(add);
    return wrap;
  }

  function supplierItem(s) {
    const item = el("li", "quote-supplier");
    const top = el("div", "quote-supplier-top");
    const name = el("span", "quote-supplier-name", s.company);
    if (s.recommended) name.append(el("span", "status-pill tone-done", "Anbefalet"));
    top.append(name, el("span", "quote-supplier-price", s.price === null ? "Ingen pris" : kr(s.price)));
    item.append(top);
    const facts = el("dl", "quote-supplier-facts");
    if (s.leadTime) facts.append(el("dt", "", "Leveringstid"), el("dd", "", s.leadTime));
    if (s.included) facts.append(el("dt", "", "Inkluderet"), el("dd", "", s.included));
    if (s.excluded) facts.append(el("dt", "", "Ekskluderet"), el("dd", "", s.excluded));
    if (facts.children.length) item.append(facts);
    const actions = el("div", "quote-supplier-actions");
    const rec = button(s.recommended ? "Fjern anbefaling" : "Markér som anbefalet", "button secondary small", s.recommended ? "star-off" : "star");
    rec.addEventListener("click", () => {
      for (const other of state.local.subcontractors) if (other.trade === s.trade) other.recommended = other === s ? !s.recommended : false;
      save({ subcontractors: state.local.subcontractors }, { now: true });
      render();
    });
    const remove = button("Fjern", "button secondary small", "trash-2");
    remove.addEventListener("click", () => {
      state.local.subcontractors = state.local.subcontractors.filter((x) => x !== s);
      save({ subcontractors: state.local.subcontractors }, { now: true });
      render();
    });
    actions.append(rec, remove);
    item.append(actions);
    return item;
  }

  function supplierForm() {
    const form = el("form", "quote-supplier-form");
    const field = (placeholder, { required = false, type = "text" } = {}) => {
      const input = el("input", "quote-input");
      input.type = type;
      input.placeholder = placeholder;
      input.required = required;
      input.setAttribute("aria-label", placeholder);
      if (type === "number") input.min = "0";
      return input;
    };
    const trade = field("Fagområde, fx El", { required: true });
    const company = field("Firmanavn", { required: true });
    const price = field("Pris ekskl. moms", { type: "number" });
    const lead = field("Leveringstid, fx 3 uger");
    const included = field("Inkluderet");
    const excluded = field("Ekskluderet");
    const submit = el("button", "button secondary small");
    submit.type = "submit";
    submit.append(icon("plus"), "Tilføj leverandør");
    form.append(trade, company, price, lead, included, excluded, submit);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      state.local.subcontractors.push({
        id: newId(),
        trade: trade.value.trim(),
        company: company.value.trim(),
        price: price.value === "" ? null : Math.max(0, Number(price.value) || 0),
        leadTime: lead.value.trim() || null,
        included: included.value.trim() || null,
        excluded: excluded.value.trim() || null,
        recommended: false,
      });
      save({ subcontractors: state.local.subcontractors }, { now: true });
      render();
    });
    return form;
  }

  // ---------- 4. Brev og forbehold ----------

  // Tilbudsbrevet ud fra tilbuddets data. "Tilbudssum: … kr. ekskl. moms" er samme linje som i agentens tilbudsmail, så en
  // prisrettelse på Godkendelser-siden også retter beløbet i brevet.
  function composeLetter() {
    const { header: h, letter } = state.data;
    const ctx = letter.context;
    const t = totals();
    const number = h.number ?? (h.version ? `v${h.version}` : null);
    const reservations = (state.local.reservations ?? []).filter((r) => r.selected);
    const questions = (state.data.review.questions ?? []).filter((q) => state.local.selectedQuestions.has(q.id));
    const parts = [
      ctx.companyName,
      `Tilbud${number ? ` ${number}` : ""} · ${dateFormat.format(new Date())}`,
      "",
      `Kære ${ctx.contactPerson || ctx.customer || "kunde"},`,
      "",
      `Tak for jeres henvendelse. Hermed vores tilbud på ${ctx.description || h.title}${ctx.address ? `, ${ctx.address}` : ""}.`,
    ];
    if (state.local.contract && state.local.contract !== "Ingen kontrakt") parts.push("", `Tilbuddet er givet på grundlag af ${state.local.contract}.`);
    parts.push("", `Tilbudssum: ${decimal.format(Math.round(t.total))} kr. ekskl. moms`);
    if (reservations.length) {
      parts.push("", "Forbehold:");
      for (const r of reservations) parts.push(`- ${r.title}${r.description ? `: ${r.description}` : ""}`);
    }
    if (questions.length) {
      parts.push("", "Vi vil gerne have afklaret:");
      for (const q of questions) parts.push(`- ${q.text}`);
    }
    parts.push("", `Tilbuddet er gældende i ${ctx.validityDays} dage.`, "", "Har I spørgsmål, er I velkomne til at kontakte os.", "", "Med venlig hilsen", ctx.companyName);
    return parts.join("\n");
  }

  const letterText = () => state.local.letter ?? composeLetter();

  function letterSection() {
    const wrap = el("div", "quote-section");
    wrap.append(reservationsCard());

    const t = totals();
    const editing = state.letterEditing;
    const aside = [];
    if (t.total > 0) {
      if (state.local.letter !== null && !editing) {
        const reset = button("Gendan standardbrev", "button secondary small", "rotate-ccw");
        reset.addEventListener("click", () => {
          state.local.letter = null;
          save({ letter: null }, { now: true });
          render();
        });
        aside.push(reset);
      }
      const edit = button(editing ? "Gem brev" : "Ret brev", editing ? "button small" : "button secondary small", editing ? "check" : "pencil");
      aside.push(edit);
      edit.addEventListener("click", () => {
        if (editing) {
          const value = wrap.querySelector(".quote-letter-editor").value.trim();
          state.local.letter = value || null;
          save({ letter: state.local.letter }, { now: true });
        }
        state.letterEditing = !editing;
        render();
      });
    }
    const box = card("Tilbudsbrev", {
      aside,
      note: t.total > 0 ? (state.local.letter !== null ? "Brevet er rettet manuelt; ændringer i pris og forbehold kommer ikke med automatisk." : "Brevet bygges af tilbuddets data og opdateres, når pris og forbehold ændres.") : null,
    });
    if (t.total <= 0) {
      box.append(emptyState({ icon: "mail", title: "Intet brev endnu", text: "Tilbudsbrevet genereres når mængder og pris er på plads." }));
    } else if (editing) {
      const editor = el("textarea", "quote-letter-editor");
      editor.value = letterText();
      editor.maxLength = 20000;
      editor.setAttribute("aria-label", "Tilbudsbrevet");
      box.append(editor);
      setTimeout(() => editor.focus(), 0);
    } else {
      box.append(el("div", "quote-letter", letterText()));
    }
    wrap.append(box);
    return wrap;
  }

  function reservationsCard() {
    const reservations = state.local.reservations;
    const box = card("Forbehold", { note: "Valgte forbehold kommer automatisk med i brevet." });
    const list = el("ul", "quote-reservations");
    if (!reservations?.length) {
      box.append(el("p", "detail-muted", "Ingen forbehold foreslået. Forbehold foreslås ud fra fundene under Gennemgang, eller tilføj dem selv."));
    } else {
      for (const r of reservations) {
        const item = el("li");
        const label = el("label", "quote-reservation");
        const check = el("input");
        check.type = "checkbox";
        check.checked = r.selected;
        check.addEventListener("change", () => {
          r.selected = check.checked;
          save({ reservations: state.local.reservations }, { now: true });
        });
        const textBox = el("span", "quote-reservation-text");
        const title = el("span", "quote-reservation-title", r.title);
        if (r.suggested) title.append(el("span", "status-pill tone-lead", "Foreslået ud fra fund"));
        textBox.append(title);
        if (r.description) textBox.append(el("span", "quote-reservation-desc", r.description));
        label.append(check, textBox);
        item.append(label);
        list.append(item);
      }
      box.append(list);
    }
    const form = el("form", "quote-add-line");
    const title = el("input", "quote-input");
    title.placeholder = "Nyt forbehold, fx Forbehold for vinterforanstaltninger";
    title.required = true;
    title.maxLength = 200;
    title.setAttribute("aria-label", "Nyt forbehold");
    const submit = el("button", "button secondary small");
    submit.type = "submit";
    submit.append(icon("plus"), "Tilføj forbehold");
    form.append(title, submit);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      state.local.reservations = [...(state.local.reservations ?? []), { id: newId(), title: title.value.trim(), description: "", suggested: false, selected: true }];
      save({ reservations: state.local.reservations }, { now: true });
      render();
    });
    box.append(form);
    return box;
  }

  // ---------- 5. Godkend og send ----------

  const STATUS = {
    done: ["Færdig", "tone-done", "check"],
    waiting: ["Afventer", "tone-active", "clock"],
    not_required: ["Ikke påkrævet", "", "minus"],
    rejected: ["Afvist", "tone-danger", "x"],
    not_sent: ["Ikke sendt", "", "circle"],
    required: ["Påkrævet", "tone-active", "shield-alert"],
  };

  function approvalSection() {
    const wrap = el("div", "quote-section");
    const { approval, header: h } = state.data;
    const t = totals();
    const action = approval.action;
    const confirmed = state.local.confirmed;

    const chain = card("Godkendelseskæde", { note: `Regler: tilbud over ${kr(approval.threshold)} ekskl. moms kræver også ledelsens godkendelse.` });
    const rows = [
      { name: h.byAgent ? "Salgsagent" : "Udarbejdet manuelt", role: "Tilbudsudkast", status: state.local.lines.length ? "done" : "waiting" },
      { name: confirmed?.by ?? "Kalkulation", role: "Mængder bekræftet", status: confirmed ? "done" : "waiting" },
      {
        name: action?.approvedBy ?? action?.rejectedBy ?? "Godkender",
        role: "Godkendelse og afsendelse (Godkendelser-siden)",
        status: !action ? "not_sent" : action.status === "approved" ? "done" : action.status === "rejected" ? "rejected" : "waiting",
        note: action?.status === "rejected" && action.rejectedReason ? `Årsag: ${action.rejectedReason}` : action?.error ? `Fejl ved afsendelse: ${action.error}` : null,
      },
      {
        name: "Ledelse",
        role: `Påkrævet over ${kr(approval.threshold)}`,
        status: t.total <= approval.threshold ? "not_required" : action?.status === "approved" ? "done" : "required",
        note: t.total > approval.threshold ? "Godkenderen indhenter ledelsens accept; platformen har ét godkendelsestrin." : null,
      },
    ];
    const list = el("ol", "quote-chain");
    for (const r of rows) {
      const [label, tone, ic] = STATUS[r.status];
      const item = el("li", `quote-chain-item ${r.status}`);
      const dot = el("span", `quote-chain-dot ${tone}`);
      dot.append(icon(ic));
      const text = el("div", "quote-chain-text");
      text.append(el("span", "quote-chain-name", r.name), el("span", "quote-chain-role", r.role));
      if (r.note) text.append(el("span", "quote-chain-note", r.note));
      item.append(dot, text, el("span", `status-pill ${tone}`, label));
      list.append(item);
    }
    chain.append(list);
    wrap.append(chain);

    const send = card("Samlet pris");
    send.append(el("p", "quote-grand-total", kr(t.total)), el("p", "detail-hint", "ekskl. moms"));
    const blockers = [];
    if (approval.locked) blockers.push(approval.lockedReason);
    if (!state.local.lines.length) blockers.push("Tilbuddet har ingen poster.");
    else if (!confirmed) blockers.push("Mængderne er ikke bekræftet under Mængder og pris.");
    if (state.local.lines.length && t.total <= 0) blockers.push("Tilbuddet har ingen pris.");
    const pendingAction = action?.status === "pending_approval";
    const submit = button(pendingAction ? "Opdatér tilbud til godkendelse" : "Send til godkendelse", "button quote-submit", "send");
    submit.disabled = blockers.length > 0 || state.submitting;
    if (state.submitting) submit.replaceChildren(icon("loader"), "Sender…");
    submit.addEventListener("click", submitForApproval);
    const actions = el("div", "quote-submit-row");
    actions.append(submit);
    if (pendingAction) {
      const link = el("a", "link", "Åbn i Godkendelser →");
      link.href = "/chat#approvals/quote";
      actions.append(link);
    }
    send.append(actions);
    for (const b of blockers) send.append(el("p", "quote-blocker", b));
    if (state.submitError) send.append(el("p", "quote-error", state.submitError));
    if (pendingAction) send.append(el("p", "detail-hint", `Tilbudsmailen venter på godkendelse siden ${timeFormat.format(new Date(action.createdAt))}. Tilbuddet sendes først til kunden, når det godkendes.`));
    wrap.append(send);
    return wrap;
  }

  async function submitForApproval() {
    state.submitting = true;
    state.submitError = null;
    render();
    try {
      await flush();
      if (state.saveError) throw new Error(state.saveError);
      const result = await request(`/api/quotes/${encodeURIComponent(id)}/submit`, { method: "POST", body: { letter: letterText() } });
      state.data = result.page;
      state.local = localFrom(result.page);
    } catch (err) {
      state.submitError = err.message;
    } finally {
      state.submitting = false;
      render();
    }
  }

  // ---------- Sidebar: prisoversigt og kommentarer ----------

  function setSidebar(open) {
    state.sidebarOpen = open;
    page.classList.toggle("sidebar-open", open);
    scrim.hidden = !open;
    document.querySelector(".quote-sidebar-toggle")?.setAttribute("aria-expanded", String(open));
  }
  scrim.addEventListener("click", () => setSidebar(false));
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && state.sidebarOpen) setSidebar(false);
  });

  let commentsBox = null;
  function renderSidebar() {
    if (!state.data) return;
    const t = totals();
    const summary = el("section", "quote-side-card");
    const head = el("div", "quote-side-head");
    head.append(el("h2", "detail-card-title", "Prisoversigt"));
    const close = button("", "icon-button quote-sidebar-close", "x");
    close.setAttribute("aria-label", "Luk prisoversigt");
    close.addEventListener("click", () => setSidebar(false));
    head.append(close);
    summary.append(head);
    const dl = el("dl", "quote-price-list");
    const row = (label, value, cls = "") => {
      const box = el("div", `quote-price-row ${cls}`.trim());
      box.append(el("dt", "", label), el("dd", "", value));
      dl.append(box);
    };
    row("Direkte omkostning", kr(t.direct));
    row(`Risikotillæg (${decimal.format(state.local.riskPercent)} %)`, kr(t.risk));
    row(`Avance (${decimal.format(state.local.marginPercent)} %)`, kr(t.margin));
    row("I alt ekskl. moms", kr(t.total), "total");
    summary.append(dl);

    if (!commentsBox) commentsBox = commentsCard();
    sidebar.replaceChildren(summary, commentsBox);
    renderIcons();
  }

  const initials = (name) =>
    (name || "?")
      .replace(/@.*/, "")
      .split(/[\s._-]+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((p) => p[0].toUpperCase())
      .join("") || "?";

  function commentItem(c) {
    const item = el("li", "quote-comment");
    const avatar = el("span", "quote-avatar", initials(c.userName));
    avatar.setAttribute("aria-hidden", "true");
    const body = el("div", "quote-comment-body");
    const top = el("div", "quote-comment-top");
    top.append(el("span", "quote-comment-name", c.userName), el("span", "quote-comment-time", timeFormat.format(new Date(c.createdAt))));
    body.append(top);
    if (c.contextLabel) body.append(el("span", "quote-comment-context", c.contextLabel));
    body.append(el("p", "quote-comment-text", c.text));
    item.append(avatar, body);
    return item;
  }

  function commentsCard() {
    const box = el("section", "quote-side-card quote-comments");
    box.append(el("h2", "detail-card-title", "Kommentarer"));
    const { available, comments } = state.data.comments;
    const list = el("ul", "quote-comment-list");
    const empty = el("p", "detail-muted", "Ingen kommentarer endnu.");
    if (comments.length) list.append(...comments.map(commentItem));
    box.append(comments.length ? list : empty);
    if (!available) {
      box.append(el("p", "quote-error", "Kommentarer kan ikke gemmes, før databasen er opdateret (migration 025)."));
      return box;
    }
    const form = el("form", "quote-comment-form");
    const context = el("select", "quote-input");
    context.setAttribute("aria-label", "Kontekst");
    const contexts = () => {
      context.replaceChildren(Object.assign(el("option", "", "Generelt"), { value: "" }));
      for (const key of sections()) context.append(Object.assign(el("option", "", SECTIONS[key].label), { value: SECTIONS[key].label }));
      state.local.lines.forEach((l, i) => {
        const label = `Linje ${i + 1} · ${l.description}`.slice(0, 120);
        context.append(Object.assign(el("option", "", label), { value: label }));
      });
      for (const r of state.local.reservations ?? []) {
        const label = `Forbehold · ${r.title}`.slice(0, 120);
        context.append(Object.assign(el("option", "", label), { value: label }));
      }
    };
    context.addEventListener("focus", () => {
      const value = context.value;
      contexts();
      context.value = value;
    });
    contexts();
    const input = el("textarea", "quote-input quote-comment-input");
    input.placeholder = "Kommentar eller @omtale…";
    input.rows = 2;
    input.maxLength = 4000;
    input.required = true;
    input.setAttribute("aria-label", "Kommentar");
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) form.requestSubmit();
    });
    const send = el("button", "button small");
    send.type = "submit";
    send.append(icon("send"), "Send");
    const error = el("p", "quote-error");
    error.hidden = true;
    const row = el("div", "quote-comment-actions");
    row.append(context, send);
    form.append(input, row, error);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const text = input.value.trim();
      if (!text) return;
      send.disabled = true;
      error.hidden = true;
      try {
        const { comment } = await request(`/api/quotes/${encodeURIComponent(id)}/comments`, { method: "POST", body: { text, contextLabel: context.value || null } });
        state.data.comments.comments.push(comment);
        if (!list.isConnected) empty.replaceWith(list);
        list.append(commentItem(comment));
        input.value = "";
        list.lastElementChild?.scrollIntoView({ block: "nearest" });
      } catch (err) {
        error.textContent = err.message;
        error.hidden = false;
      } finally {
        send.disabled = false;
      }
    });
    box.append(form);
    return box;
  }

  // ---------- Visning ----------

  const RENDERERS = { review: reviewSection, pricing: pricingSection, subcontractors: subcontractorsSection, letter: letterSection, approval: approvalSection };

  let stepSlot = null;
  function renderStep() {
    if (!stepSlot) return;
    confirmBar = null;
    const section = el("div", "quote-step-body");
    section.append(el("h2", "quote-step-title", SECTIONS[state.step].label), RENDERERS[state.step](), stepFooter());
    stepSlot.replaceChildren(section);
    renderIcons();
  }

  function render() {
    stepSlot = el("div");
    content.replaceChildren(header(), stepper(), stepSlot);
    renderStep();
    renderSidebar();
  }

  async function load() {
    try {
      const data = await request(`/api/quotes/${encodeURIComponent(id)}`);
      state.data = data;
      state.local = localFrom(data);
      const fromHash = window.location.hash.replace(/^#/, "");
      state.step = sections().includes(fromHash) ? fromHash : sections()[0];
      document.title = `${data.header.customer ? `${data.header.customer} · ` : ""}Tilbud · ${typeof APP_NAME === "string" ? APP_NAME : "ABSALO"}`;
      render();
    } catch (err) {
      content.replaceChildren(emptyState({ icon: "file-x", title: "Tilbuddet kunne ikke vises", text: err.message, action: { label: "Tilbage til tilbud", icon: "arrow-left", onClick: () => (window.location.href = "/overview?tab=quotes") } }));
      sidebar.hidden = true;
      renderIcons();
    }
  }

  renderIcons();
  load();
})();

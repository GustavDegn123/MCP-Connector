// "Nyt tilbud" uden henvendelse: dialogen fra Overblik → Tilbud (NewQuote.open()) og en ny version på en eksisterende sag fra
// sagsdetaljerne (NewQuote.forProject(id)). Kunden vælges (GET /api/customers) eller oprettes, opgavetypen vælges fra
// organisationens prisregler (GET /api/pricing-rules); POST /api/quotes opretter kunde, sag og et udkast, og brugeren sendes
// til tilbudssiden (/quotes/:id). Kundedata er upålidelig tekst og sættes kun som tekst.

const NewQuote = (() => {
  const { el, icon } = UiHelpers;
  let dialog = null;

  async function request(url, options = {}) {
    const res = await fetch(url, options);
    if (res.status === 401) {
      window.location.href = "/login";
      throw new Error("Ikke logget ind");
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Handlingen kunne ikke udføres (${res.status}).`);
    return data;
  }

  const postJson = (url, body) => request(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  function field(label, input, hint) {
    const wrap = el("label", "new-quote-field");
    wrap.append(label, input);
    if (hint) wrap.append(el("small", "new-quote-hint", hint));
    return wrap;
  }

  function input(name, { type = "text", placeholder = "", maxLength, autocomplete = "off", required = false } = {}) {
    const node = el("input");
    node.name = name;
    node.type = type;
    node.placeholder = placeholder;
    node.autocomplete = autocomplete;
    if (maxLength) node.maxLength = maxLength;
    if (required) node.required = true;
    return node;
  }

  function build() {
    const node = el("dialog", "modal new-quote-dialog");
    node.setAttribute("aria-labelledby", "new-quote-title");
    document.body.append(node);
    node.addEventListener("close", () => node.replaceChildren());
    return node;
  }

  // ---------- Kunde ----------

  function customerSection(state, onAddress) {
    const section = el("fieldset", "new-quote-section");
    section.append(el("legend", "", "Kunde"));

    const choice = el("div", "view-toggle new-quote-choice");
    choice.setAttribute("role", "group");
    choice.setAttribute("aria-label", "Kunde");
    const existingBox = el("div", "new-quote-existing");
    const newBox = el("div", "new-quote-new");
    for (const [key, label] of [["existing", "Eksisterende kunde"], ["new", "Ny kunde"]]) {
      const b = el("button", "view-toggle-button", label);
      b.type = "button";
      b.dataset.mode = key;
      b.addEventListener("click", () => setMode(key));
      choice.append(b);
    }

    // Eksisterende: søg og vælg.
    const search = input("customerSearch", { type: "search", placeholder: "Søg på navn eller kontaktperson" });
    search.setAttribute("aria-label", "Søg efter kunde");
    const results = el("div", "new-quote-results");
    results.setAttribute("role", "listbox");
    results.setAttribute("aria-label", "Kunder");
    const selected = el("div", "new-quote-selected");
    selected.hidden = true;
    existingBox.append(search, results, selected);

    let timer = null;
    let seq = 0;
    async function find() {
      const mine = ++seq;
      try {
        const { customers } = await request(`/api/customers?search=${encodeURIComponent(search.value.trim())}`);
        if (mine !== seq) return;
        results.replaceChildren(
          ...(customers.length
            ? customers.map((c) => {
                const row = el("button", "new-quote-result");
                row.type = "button";
                row.setAttribute("role", "option");
                row.append(el("strong", "", c.name), el("span", "", [c.contactPerson, c.email, c.address].filter(Boolean).join(" · ")));
                row.addEventListener("click", () => pick(c));
                return row;
              })
            : [el("p", "new-quote-hint", search.value.trim() ? "Ingen kunder matcher. Opret en ny kunde i stedet." : "Ingen kunder endnu. Opret en ny kunde.")]),
        );
      } catch (err) {
        if (mine === seq) results.replaceChildren(el("p", "new-quote-hint", err.message));
      }
    }
    search.addEventListener("input", () => {
      clearTimeout(timer);
      timer = setTimeout(find, 200);
    });

    function pick(customer) {
      state.customer = customer;
      search.hidden = true;
      results.hidden = true;
      const change = el("button", "button secondary small", "Skift");
      change.type = "button";
      change.addEventListener("click", () => {
        state.customer = null;
        selected.hidden = true;
        search.hidden = false;
        results.hidden = false;
        search.focus();
      });
      const info = el("div", "new-quote-selected-text");
      info.append(el("strong", "", customer.name), el("span", "", [customer.email, customer.phone, customer.address].filter(Boolean).join(" · ") || "Ingen kontaktoplysninger"));
      selected.replaceChildren(info, change);
      selected.hidden = false;
      if (customer.address) onAddress(customer.address);
    }

    // Ny: navn (påkrævet), email, telefon og adresse.
    const name = input("name", { placeholder: "Firma eller privatperson", maxLength: 200, autocomplete: "organization" });
    const email = input("email", { type: "email", placeholder: "kunde@firma.dk", maxLength: 320, autocomplete: "email" });
    const phone = input("phone", { type: "tel", maxLength: 50, autocomplete: "tel" });
    const address = input("customerAddress", { maxLength: 300, autocomplete: "street-address" });
    address.addEventListener("input", () => onAddress(address.value.trim()));
    const row = el("div", "new-quote-row");
    row.append(field("Email", email), field("Telefon", phone));
    newBox.append(field("Navn *", name), row, field("Adresse", address));
    state.newCustomer = { name, email, phone, address };

    function setMode(mode) {
      state.mode = mode;
      for (const b of choice.children) b.setAttribute("aria-pressed", String(b.dataset.mode === mode));
      existingBox.hidden = mode !== "existing";
      newBox.hidden = mode !== "new";
      (mode === "existing" ? (state.customer ? selected.querySelector("button") : search) : name).focus();
    }

    section.append(choice, existingBox, newBox);
    return { section, setMode, find };
  }

  // ---------- Opgave ----------

  function taskSection(state, projectTypes) {
    const section = el("fieldset", "new-quote-section");
    section.append(el("legend", "", "Opgave"));
    const address = input("address", { placeholder: "Hvor arbejdet udføres", maxLength: 300, autocomplete: "street-address" });
    let type;
    if (projectTypes.length) {
      type = el("select");
      type.name = "type";
      type.append(Object.assign(el("option", "", "Vælg opgavetype"), { value: "" }));
      for (const t of projectTypes) type.append(Object.assign(el("option", "", `${t.type.charAt(0).toUpperCase()}${t.type.slice(1)} (pr. ${t.unit})`), { value: t.type }));
    } else {
      type = input("type", { placeholder: "Fx fraflytning, badeværelse eller tag", maxLength: 100 });
    }
    const area = input("squareMeters", { type: "number", placeholder: "0" });
    area.min = "0";
    area.step = "any";
    area.inputMode = "decimal";
    const description = el("textarea");
    description.name = "description";
    description.rows = 3;
    description.maxLength = 5000;
    description.placeholder = "Hvad skal laves? Teksten bliver tilbuddets første linje.";
    const row = el("div", "new-quote-row");
    row.append(field("Opgavetype", type), field("Areal (m²)", area));
    section.append(
      field("Adresse", address),
      row,
      el("p", "new-quote-hint", projectTypes.length ? "Med opgavetype og m² foreslår vi en pris ud fra jeres prisregler og tidligere sager." : "Jeres organisation har ingen prisregler endnu, så prisen sættes på tilbudssiden."),
      field("Beskrivelse", description),
    );
    state.task = { address, type, area, description };
    return section;
  }

  // ---------- Afsendelse ----------

  function payload(state) {
    const value = (node) => node.value.trim() || undefined;
    let customer;
    if (state.mode === "existing") {
      if (!state.customer) throw new Error("Vælg en kunde, eller opret en ny.");
      customer = { customerId: state.customer.id };
    } else {
      const { name, email, phone, address } = state.newCustomer;
      if (!name.value.trim()) throw new Error("Skriv kundens navn.");
      if (email.value.trim() && !email.checkValidity()) throw new Error("Kundens email er ugyldig.");
      customer = { name: name.value.trim(), email: value(email), phone: value(phone), address: value(address) };
    }
    const { address, type, area, description } = state.task;
    const squareMeters = area.value.trim() ? Number(area.value.replace(",", ".")) : undefined;
    if (squareMeters !== undefined && !(squareMeters > 0)) throw new Error("Arealet skal være et positivt tal.");
    return { customer, project: { address: value(address), type: value(type), squareMeters, description: value(description) } };
  }

  async function open() {
    dialog ??= build();
    const state = { mode: "existing", customer: null, newCustomer: null, task: null };
    const form = el("form", "new-quote-form");
    form.noValidate = true;
    const title = el("h2", "", "Nyt tilbud");
    title.id = "new-quote-title";
    const error = el("p", "form-error");
    error.setAttribute("role", "alert");
    error.hidden = true;
    form.append(title, el("p", "", "Opret et tilbud direkte, uden en henvendelse fra indbakken. Du redigerer poster og pris på tilbudssiden bagefter."), error);
    dialog.replaceChildren(form);
    if (!dialog.open) dialog.showModal();

    const projectTypes = await request("/api/pricing-rules").then((d) => d.projectTypes, () => []);
    // Opgavens adresse følger kundens, indtil brugeren selv skriver i feltet.
    let taskAddressTouched = false;
    const customer = customerSection(state, (address) => {
      if (state.task && !taskAddressTouched) state.task.address.value = address;
    });
    const task = taskSection(state, projectTypes);
    state.task.address.addEventListener("input", () => (taskAddressTouched = true));

    const actions = el("div", "actions");
    const cancel = el("button", "button secondary", "Annullér");
    cancel.type = "button";
    cancel.addEventListener("click", () => dialog.close());
    const submit = el("button", "button");
    submit.type = "submit";
    submit.append(icon("file-plus"), "Opret tilbud");
    actions.append(cancel, submit);
    form.append(customer.section, task, actions);

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      error.hidden = true;
      let body;
      try {
        body = payload(state);
      } catch (err) {
        error.textContent = err.message;
        error.hidden = false;
        return;
      }
      submit.disabled = true;
      cancel.disabled = true;
      try {
        const { quoteId } = await postJson("/api/quotes", body);
        window.location.href = `/quotes/${encodeURIComponent(quoteId)}`;
      } catch (err) {
        error.textContent = err.message;
        error.hidden = false;
        submit.disabled = false;
        cancel.disabled = false;
      }
    });

    customer.setMode("existing");
    customer.find();
    renderIcons();
  }

  // Ny tilbudsversion på sagen; sender brugeren til tilbudssiden. Fejl vises som en besked fra kalderen.
  async function forProject(projectId) {
    const { quoteId } = await postJson(`/api/projects/${encodeURIComponent(projectId)}/quotes`, {});
    window.location.href = `/quotes/${encodeURIComponent(quoteId)}`;
  }

  return { open, forProject };
})();

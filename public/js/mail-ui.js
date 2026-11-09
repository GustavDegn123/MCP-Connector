// Mails, indbakke-agenten har scannet, som rækker på projektdetaljen (GET /api/projects/:id/mails): klassificering, kundens svar,
// mailens tekst og "Markér som håndteret" (PATCH /api/inbox/:id). Nye henvendelser og kundesvar står som opgaver på chattens
// startskærm (chat-overview.js). Mailtekst er upålidelig brugerdata: den sættes kun som tekst, og det, der sendes til chatten,
// er én kort linje.

const InboxUi = (() => {
  const { el, icon } = UiHelpers;

  const CLASSIFICATIONS = {
    lead: { label: "Lead", plural: "Leads", tone: "lead" },
    quote_response: { label: "Kundesvar", plural: "Kundesvar", tone: "response" },
    invoice: { label: "Faktura", plural: "Fakturaer", tone: "invoice" },
    other: { label: "Andet", plural: "Andet", tone: "other" },
  };
  const RESPONSE_TYPES = { accepted: "Accept", rejected: "Afslag", question: "Spørgsmål", negotiation: "Forhandling", unclear: "Uklart svar" };
  const URGENCY = { urgent: "Haster", flexible: "Fleksibel" };

  const timeFormat = new Intl.DateTimeFormat("da-DK", { hour: "2-digit", minute: "2-digit" });
  const dayFormat = new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short" });
  function when(iso) {
    if (!iso) return "";
    const date = new Date(iso);
    const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(date).setHours(0, 0, 0, 0)) / 86_400_000);
    if (days === 0) return `kl. ${timeFormat.format(date)}`;
    if (days === 1) return "i går";
    return dayFormat.format(date).replace(/([a-zæøå])\./, "$1");
  }
  // Én linje til chatten: ingen linjeskift eller kontroltegn, kort.
  const oneLine = (text, max = 80) => String(text ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
  const sender = (item) => item.from.name || item.from.email || "Ukendt afsender";

  async function setProcessed(item, processed) {
    const res = await fetch(`/api/inbox/${encodeURIComponent(item.id)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ processed }),
    });
    if (res.status === 401) return void (window.location.href = "/login");
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Mailen kunne ikke opdateres (${res.status}).`);
    return data.item;
  }

  function badge(item) {
    const def = CLASSIFICATIONS[item.classification] || CLASSIFICATIONS.other;
    return el("span", `mail-badge tone-${def.tone}`, def.label);
  }

  // Den korte forklaring under emnet: hvad kunden vil (lead), hvad kunden svarede (kundesvar), ellers starten af mailen.
  function summary(item) {
    if (item.lead) return [item.lead.projectType, item.lead.address, item.lead.description].filter(Boolean).join(" · ");
    if (item.response?.summary) return item.response.summary;
    return oneLine(item.preview, 160);
  }

  function actions(item, onChanged) {
    const bar = el("div", "mail-actions");
    const button = (label, iconName, onClick, primary = false) => {
      const b = el("button", primary ? "button small" : "button secondary small");
      b.type = "button";
      b.append(icon(iconName), label);
      b.addEventListener("click", async (event) => {
        event.stopPropagation();
        b.disabled = true;
        try {
          await onClick();
        } catch (err) {
          window.alert(err.message);
        } finally {
          b.disabled = false;
        }
      });
      return b;
    };
    const from = oneLine(`${sender(item)}${item.from.email && item.from.name ? ` <${item.from.email}>` : ""}`);
    if (item.classification === "lead" && !item.processed) {
      bar.append(button("Opret sag og tilbud", "file-plus", async () => ChatApp.askInChat(`Opret sag og tilbud fra henvendelsen fra ${from} (inbox_item_id ${item.id}).`), true));
    }
    if (item.classification === "quote_response" && !item.processed) {
      bar.append(button("Svar i chatten", "message-square", async () => ChatApp.askInChat(`Hjælp mig med at svare på kundesvaret fra ${from}: "${oneLine(item.subject)}".`), true));
    }
    if (item.project) {
      const link = el("a", "button secondary small");
      link.href = `#projects/${encodeURIComponent(item.project.id)}`;
      link.append(icon("clipboard-list"), "Åbn projekt");
      link.addEventListener("click", (event) => event.stopPropagation());
      bar.append(link);
    }
    bar.append(
      item.processed
        ? button("Markér som ventende", "rotate-ccw", async () => onChanged?.(await setProcessed(item, false)))
        : button("Markér som håndteret", "check", async () => onChanged?.(await setProcessed(item, true))),
    );
    return bar;
  }

  // Én mail. Klik folder mailens tekst og handlingerne ud. showProject: false på projektdetaljen, hvor sagen er givet.
  function row(item, { onChanged, showProject = true } = {}) {
    const li = el("li", item.processed ? "mail-row processed" : "mail-row");
    const head = el("button", "mail-head");
    head.type = "button";
    head.setAttribute("aria-expanded", "false");

    const main = el("span", "mail-main");
    const top = el("span", "mail-top");
    top.append(el("span", "mail-from", sender(item)), badge(item));
    if (item.response) top.append(el("span", `mail-response ${item.response.type}`, RESPONSE_TYPES[item.response.type] || item.response.type));
    if (item.lead?.urgency && URGENCY[item.lead.urgency]) top.append(el("span", `mail-urgency ${item.lead.urgency}`, URGENCY[item.lead.urgency]));
    main.append(top, el("span", "mail-subject", item.subject || "(intet emne)"));
    const text = summary(item);
    if (text) main.append(el("span", "mail-summary", text));
    if (showProject && item.project) {
      const project = el("span", "mail-project");
      project.append(icon("clipboard-list"), item.project.title);
      main.append(project);
    }

    const side = el("span", "mail-side");
    const time = el("time", "mail-time", when(item.receivedAt));
    if (item.receivedAt) time.dateTime = item.receivedAt;
    side.append(time, el("span", item.processed ? "mail-state done" : "mail-state", item.processed ? "Håndteret" : "Venter"));
    head.append(main, side);

    const body = el("div", "mail-body");
    body.hidden = true;
    if (item.from.email) body.append(el("p", "mail-address", item.from.email));
    if (item.preview) body.append(el("p", "mail-preview", item.preview));
    body.append(actions(item, onChanged));

    head.addEventListener("click", () => {
      body.hidden = !body.hidden;
      head.setAttribute("aria-expanded", String(!body.hidden));
      li.classList.toggle("open", !body.hidden);
      if (!body.hidden) renderIcons();
    });
    li.append(head, body);
    return li;
  }

  async function listForProject(projectId) {
    const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/mails`);
    if (res.status === 401) return void (window.location.href = "/login");
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Mailene kunne ikke hentes (${res.status}).`);
    return data.items;
  }

  return { CLASSIFICATIONS, row, listForProject };
})();

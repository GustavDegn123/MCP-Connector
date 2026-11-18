// Bekræftelseskort før handlinger med sideeffekter (mails, fakturaer, projekter …): tekster pr. tool og selve kortet.

import { streamInto } from "./chat-stream.js";
import { scrollToBottom, setBusy, setInputLocked, updateWelcome } from "./chat-core.js";
import { input, messagesEl, state } from "./chat-state.js";
// Tider uden offset vises som de står (vægurstid i kalenderens tidszone).
function formatEventTime(start, end) {
  const s = new Date(start);
  const e = new Date(end);
  if (Number.isNaN(s.getTime()) || Number.isNaN(e.getTime())) return [start, end].filter(Boolean).join(" – ");
  const date = new Intl.DateTimeFormat("da-DK", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
  const time = new Intl.DateTimeFormat("da-DK", { hour: "2-digit", minute: "2-digit" });
  return s.toDateString() === e.toDateString()
    ? `${date.format(s)}, ${time.format(s)}–${time.format(e)}`
    : `${date.format(s)} ${time.format(s)} – ${date.format(e)} ${time.format(e)}`;
}

// Prisgrundlag på tilbudslinjer (samme ikoner som på tilbudssiden, quotes.js).
const PRICE_SOURCE_ICONS = { pricelist: "📋", historical: "📊", ai_estimate: "🤖", manual: "✏️" };
const CONFIDENCE_TEXT = { high: "høj sikkerhed", medium: "middel sikkerhed", low: "lav sikkerhed" };

function formatAmount(value) {
  return new Intl.NumberFormat("da-DK", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value);
}

// Projekter og tilbud: beløb i DKK, tidsmål i timer, datoer som YYYY-MM-DD.
const formatDkk = (value) => (typeof value === "number" ? `${formatAmount(value)} kr.` : "");
const formatHours = (value) => (typeof value === "number" ? `${new Intl.NumberFormat("da-DK", { maximumFractionDigits: 2 }).format(value)} t` : "");
const formatDate = (value) => (value ? new Intl.DateTimeFormat("da-DK", { dateStyle: "long" }).format(new Date(`${value}T12:00:00`)) : "");
const PROJECT_STATUS_NAMES = { ny: "Ny", tilbud_sendt: "Tilbud sendt", accepteret: "Accepteret", i_gang: "I gang", afsluttet: "Afsluttet", annulleret: "Tabt" };
const projectStatusName = (status) => PROJECT_STATUS_NAMES[status] || status || "";
const QUOTE_STATUS_NAMES = { udkast: "Udkast", sendt: "Sendt", accepteret: "Accepteret", afvist: "Afvist" };
const quoteStatusName = (status) => QUOTE_STATUS_NAMES[status] || status || "";
// "Projekt · tilbud v2" for kortene om tilbud og linjeposter.
const quoteLabel = (d, version) => [d.project, version ? `tilbud v${version}` : ""].filter(Boolean).join(" · ");
// "gammel → ny" for et felt, der ændres; tom, hvis feltet ikke ændres.
function formatChange(field, format, empty) {
  if (!field) return "";
  const show = (value) => (value === null || value === undefined || value === "" ? empty : format(value));
  return field.from === undefined ? show(field.to) : `${show(field.from)} → ${show(field.to)}`;
}

const CONFIRMATIONS = {
  confirm_send: {
    title: "Send denne mail?",
    confirmLabel: "Send",
    rows: (d) => [["Til", d.to], ["Cc", d.cc], ["Bcc", d.bcc], ["Emne", d.subject || "(intet emne)"]],
    body: (d) => d.body || "(tom besked)",
    outcome: (ok) => (ok ? "Du bekræftede afsendelsen." : "Du annullerede afsendelsen."),
    note: (ok) => (ok ? "[Brugeren bekræftede afsendelsen af mailen.]" : "[Brugeren annullerede afsendelsen af mailen.]"),
  },
  confirm_create_event: {
    title: "Opret denne begivenhed?",
    confirmLabel: "Opret",
    rows: (d) => [
      ["Emne", d.subject || "(intet emne)"],
      ["Tid", formatEventTime(d.start, d.end)],
      ["Sted", d.location],
      ["Deltagere", d.attendees],
      ["Online", d.isOnlineMeeting ? "Ja, onlinemøde" : ""],
    ],
    body: () => null,
    outcome: (ok) => (ok ? "Du bekræftede oprettelsen." : "Du annullerede oprettelsen."),
    note: (ok) => (ok ? "[Brugeren bekræftede oprettelsen af begivenheden.]" : "[Brugeren annullerede oprettelsen af begivenheden.]"),
  },
  confirm_slack_post: {
    title: "Send denne Slack-besked?",
    confirmLabel: "Send",
    rows: (d) => [["Kanal", d.channel && !/^[CGD][A-Z0-9]{6,}$/.test(d.channel) ? `#${d.channel.replace(/^#/, "")}` : d.channel]],
    body: (d) => d.text || "(tom besked)",
    outcome: (ok) => (ok ? "Du bekræftede beskeden." : "Du annullerede beskeden."),
    note: (ok) => (ok ? "[Brugeren bekræftede Slack-beskeden.]" : "[Brugeren annullerede Slack-beskeden.]"),
  },
  confirm_upload_file: {
    title: "Gem denne fil i OneDrive?",
    confirmLabel: "Gem",
    rows: (d) => [
      ["Fil", d.path],
      ["Handling", d.overwrite === true ? "Overskriver eksisterende fil" : d.overwrite === false ? "Opretter ny fil" : ""],
    ],
    body: (d) => d.content || "(tom fil)",
    outcome: (ok) => (ok ? "Du bekræftede gemningen." : "Du annullerede gemningen."),
    note: (ok) => (ok ? "[Brugeren bekræftede gemningen af filen i OneDrive.]" : "[Brugeren annullerede gemningen af filen i OneDrive.]"),
  },
  confirm_create_task: {
    title: "Opret denne opgave?",
    confirmLabel: "Opret",
    rows: (d) => [
      ["Opgave", d.title],
      ["Liste", d.list],
      ["Deadline", d.dueDate ? new Intl.DateTimeFormat("da-DK", { dateStyle: "long" }).format(new Date(`${d.dueDate}T12:00:00`)) : ""],
      ["Vigtighed", { low: "Lav", normal: "Normal", high: "Høj" }[d.importance] || ""],
    ],
    body: (d) => d.body || null,
    outcome: (ok) => (ok ? "Du bekræftede oprettelsen." : "Du annullerede oprettelsen."),
    note: (ok) => (ok ? "[Brugeren bekræftede oprettelsen af opgaven.]" : "[Brugeren annullerede oprettelsen af opgaven.]"),
  },
  confirm_complete_task: {
    title: "Markér opgaven som fuldført?",
    confirmLabel: "Fuldfør",
    rows: (d) => [["Opgave", d.title], ["Liste", d.list]],
    body: () => null,
    outcome: (ok) => (ok ? "Du markerede opgaven som fuldført." : "Du annullerede."),
    note: (ok) => (ok ? "[Brugeren bekræftede, at opgaven markeres som fuldført.]" : "[Brugeren annullerede fuldførelsen af opgaven.]"),
  },
  confirm_create_economic_draft: {
    title: "Opret fakturakladde i e-conomic?",
    confirmLabel: "Opret kladde",
    rows: (d) => [["Kunde", d.customer], ["Beløb ekskl. moms", typeof d.netTotal === "number" ? formatAmount(d.netTotal) : ""]],
    body: (d) =>
      Array.isArray(d.lines)
        ? d.lines
            .map((l) => `${l.quantity} × ${l.description}${l.productNumber ? ` (vare ${l.productNumber})` : ""} à ${formatAmount(l.unitNetPrice)}`)
            .join("\n")
        : null,
    outcome: (ok) => (ok ? "Du bekræftede oprettelsen af kladden." : "Du annullerede oprettelsen."),
    note: (ok) => (ok ? "[Brugeren bekræftede oprettelsen af fakturakladden i e-conomic.]" : "[Brugeren annullerede oprettelsen af fakturakladden i e-conomic.]"),
  },
  confirm_create_dinero_invoice: {
    title: "Opret fakturakladde i Dinero?",
    confirmLabel: "Opret kladde",
    rows: (d) => [
      ["Kunde", d.customer],
      ["Dato", d.date || "I dag"],
      ["Overskrift", d.description],
      ["Beløb ekskl. moms", typeof d.netTotal === "number" ? `${formatAmount(d.netTotal)} ${d.currency || ""}`.trim() : ""],
    ],
    body: (d) =>
      Array.isArray(d.lines)
        ? d.lines
            .map((l) => {
              const text = l.description || (l.productGuid ? "Produkt" : "");
              const price = typeof l.unitPrice === "number" ? ` à ${formatAmount(l.unitPrice)}` : " (produktets pris)";
              return `${l.quantity} × ${text}${price}${l.discount ? ` −${l.discount}%` : ""}`;
            })
            .join("\n")
        : null,
    outcome: (ok) => (ok ? "Du bekræftede oprettelsen af kladden." : "Du annullerede oprettelsen."),
    note: (ok) => (ok ? "[Brugeren bekræftede oprettelsen af fakturakladden i Dinero.]" : "[Brugeren annullerede oprettelsen af fakturakladden i Dinero.]"),
  },
  confirm_create_dinero_contact: {
    title: "Opret kontakt i Dinero?",
    confirmLabel: "Opret kontakt",
    rows: (d) => [
      ["Navn", d.name],
      ["Type", d.isPerson ? "Privatperson" : "Virksomhed"],
      ["Adresse", d.address],
      ["Email", d.email],
      ["Telefon", d.phone],
      ["CVR", d.vatNumber],
    ],
    body: () => null,
    outcome: (ok) => (ok ? "Du bekræftede oprettelsen." : "Du annullerede oprettelsen."),
    note: (ok) => (ok ? "[Brugeren bekræftede oprettelsen af kontakten i Dinero.]" : "[Brugeren annullerede oprettelsen af kontakten i Dinero.]"),
  },
  // e-Regnskab: serveren sender titel, rækker og linjer (src/connectors/eregnskab/tools.ts, eregnskabConfirmDetails).
  confirm_eregnskab_action: {
    title: (d) => `${d.title || "Udfør handlingen i e-Regnskab?"}${d.demo ? " (demo mode)" : ""}`,
    confirmLabel: (d) => d.confirmLabel || "Bekræft",
    rows: (d) => (Array.isArray(d.rows) ? d.rows : []),
    body: (d) => d.body || null,
    outcome: (ok) => (ok ? "Du bekræftede handlingen i e-Regnskab." : "Du annullerede handlingen."),
    note: (ok) => (ok ? "[Brugeren bekræftede handlingen i e-Regnskab.]" : "[Brugeren annullerede handlingen i e-Regnskab.]"),
  },
  // Ordrestyring: samme format som e-Regnskab (src/connectors/ordrestyring/tools.ts, ordrestyringConfirmDetails).
  confirm_ordrestyring_action: {
    title: (d) => `${d.title || "Udfør handlingen i Ordrestyring?"}${d.demo ? " (demo mode)" : ""}`,
    confirmLabel: (d) => d.confirmLabel || "Bekræft",
    rows: (d) => (Array.isArray(d.rows) ? d.rows : []),
    body: (d) => d.body || null,
    outcome: (ok) => (ok ? "Du bekræftede handlingen i Ordrestyring." : "Du annullerede handlingen."),
    note: (ok) => (ok ? "[Brugeren bekræftede handlingen i Ordrestyring.]" : "[Brugeren annullerede handlingen i Ordrestyring.]"),
  },
  confirm_payment_reminder: {
    title: "Send denne betalingspåmindelse?",
    confirmLabel: "Send påmindelse",
    rows: (d) => [["Kunde", d.customer], ["Til", d.to], ["Emne", d.subject], ["Sendes via", d.from]],
    body: (d) => d.body || null,
    outcome: (ok) => (ok ? "Du bekræftede afsendelsen af påmindelsen." : "Du annullerede påmindelsen."),
    note: (ok) => (ok ? "[Brugeren bekræftede afsendelsen af betalingspåmindelsen.]" : "[Brugeren annullerede betalingspåmindelsen.]"),
  },
  confirm_book_economic_invoice: {
    title: "Bogfør fakturaen i e-conomic?",
    confirmLabel: "Bogfør",
    rows: (d) => [
      ["Kladde", d.draftInvoiceNumber ? `Nr. ${d.draftInvoiceNumber}` : ""],
      ["Kunde", d.customer],
      ["Dato", d.date],
      ["Beløb inkl. moms", typeof d.grossAmount === "number" ? `${formatAmount(d.grossAmount)} ${d.currency || ""}`.trim() : ""],
      ["Bemærk", "Bogføring kan ikke fortrydes"],
    ],
    body: () => null,
    outcome: (ok) => (ok ? "Du bekræftede bogføringen." : "Du annullerede bogføringen."),
    note: (ok) => (ok ? "[Brugeren bekræftede bogføringen af fakturaen i e-conomic.]" : "[Brugeren annullerede bogføringen af fakturaen i e-conomic.]"),
  },
  confirm_create_project: {
    title: "Opret dette projekt?",
    confirmLabel: "Opret projekt",
    rows: (d) => [
      ["Titel", d.title],
      ["Kunde", d.customer],
      ["Adresse", d.address],
      ["Projekttype", d.type],
      ["Areal", typeof d.squareMeters === "number" ? `${new Intl.NumberFormat("da-DK").format(d.squareMeters)} m²` : ""],
      ["Deadline", formatDate(d.deadline)],
    ],
    body: (d) => d.notes || null,
    outcome: (ok) => (ok ? "Du bekræftede oprettelsen af projektet." : "Du annullerede oprettelsen."),
    note: (ok) => (ok ? "[Brugeren bekræftede oprettelsen af projektet.]" : "[Brugeren annullerede oprettelsen af projektet.]"),
  },
  confirm_update_project: {
    title: "Opdater dette projekt?",
    confirmLabel: "Opdater",
    rows: (d) => [
      ["Projekt", d.project],
      ["Status", formatChange(d.status, projectStatusName, "–")],
      ["Deadline", formatChange(d.deadline, formatDate, "Ingen")],
      ["Noter", d.notes ? (d.notes.to ? "Erstattes med teksten nedenfor" : "Fjernes") : ""],
    ],
    body: (d) => d.notes?.to || null,
    outcome: (ok) => (ok ? "Du bekræftede ændringen af projektet." : "Du annullerede ændringen."),
    note: (ok) => (ok ? "[Brugeren bekræftede ændringen af projektet.]" : "[Brugeren annullerede ændringen af projektet.]"),
  },
  confirm_create_project_customer: {
    title: "Opret denne kunde?",
    confirmLabel: "Opret kunde",
    rows: (d) => [["Navn", d.name], ["Kontaktperson", d.contactPerson], ["Email", d.email], ["Telefon", d.phone], ["Adresse", d.address]],
    body: (d) => d.notes || null,
    outcome: (ok) => (ok ? "Du bekræftede oprettelsen af kunden." : "Du annullerede oprettelsen."),
    note: (ok) => (ok ? "[Brugeren bekræftede oprettelsen af kunden.]" : "[Brugeren annullerede oprettelsen af kunden.]"),
  },
  confirm_create_quote: {
    title: "Opret dette tilbud?",
    confirmLabel: "Opret tilbud",
    rows: (d) => [["Projekt", d.project], ["Adresse", d.address], ["Timer i alt", formatHours(d.totalHours)], ["Total", formatDkk(d.total)]],
    body: (d) =>
      Array.isArray(d.lines)
        ? [
            ...d.lines.map(
              (l) =>
                `${l.description}${l.trade ? ` (${l.trade})` : ""}: ${formatHours(l.estimatedHours)} à ${formatDkk(l.hourlyRate)}` +
                `${l.estimatedMaterials ? ` + materialer ${formatDkk(l.estimatedMaterials)}` : ""} = ${formatDkk(l.lineTotal)}` +
                // Prisgrundlaget (AI'ens angivelse), så brugeren ser hvorfra prisen kommer, før tilbuddet oprettes.
                (l.priceSource?.reasoning ? `\n   ${PRICE_SOURCE_ICONS[l.priceSource.type] ?? ""} ${l.priceSource.reasoning}${CONFIDENCE_TEXT[l.priceSource.confidence] ? ` (${CONFIDENCE_TEXT[l.priceSource.confidence]})` : ""}` : ""),
            ),
            ...(d.notes ? ["", d.notes] : []),
          ].join("\n")
        : null,
    outcome: (ok) => (ok ? "Du bekræftede oprettelsen af tilbuddet." : "Du annullerede oprettelsen."),
    note: (ok) => (ok ? "[Brugeren bekræftede oprettelsen af tilbuddet.]" : "[Brugeren annullerede oprettelsen af tilbuddet.]"),
  },
  confirm_create_quote_from_lead: {
    title: "Opret projekt og tilbud fra henvendelsen?",
    confirmLabel: "Opret projekt og tilbud",
    rows: (d) => [
      ["Kunde", d.customerStatus ? `${d.customer} · ${d.customerStatus}` : d.customer],
      ["Kontaktperson", d.contactPerson],
      ["Email", d.email],
      ["Telefon", d.phone],
      ["Projekt", d.project],
      ["Projekttype", d.type],
      ["Areal", typeof d.squareMeters === "number" ? `${new Intl.NumberFormat("da-DK").format(d.squareMeters)} m²` : ""],
      ["Beløb ekskl. moms", typeof d.amount === "number" ? formatDkk(d.amount) : d.amountText],
    ],
    body: (d) => [d.description, d.notes].filter(Boolean).join("\n\n") || null,
    outcome: (ok) => (ok ? "Du bekræftede oprettelsen af projekt og tilbud." : "Du annullerede oprettelsen."),
    note: (ok) => (ok ? "[Brugeren bekræftede oprettelsen af projekt og tilbud fra henvendelsen.]" : "[Brugeren annullerede oprettelsen af projekt og tilbud fra henvendelsen.]"),
  },
  confirm_send_quote_email: {
    title: "Send tilbuddet til kunden?",
    confirmLabel: "Send tilbud",
    rows: (d) => [
      ["Kunde", d.customer],
      ["Projekt", d.project],
      ["Til", d.to],
      ["Emne", d.subject],
      ["Tilbudssum ekskl. moms", formatDkk(d.totalExclVat)],
      ["Vedhæftet", d.attachment],
      ["Sendes via", d.from],
    ],
    body: (d) => d.body || null,
    outcome: (ok) => (ok ? "Du bekræftede afsendelsen af tilbuddet." : "Du annullerede afsendelsen."),
    note: (ok) => (ok ? "[Brugeren bekræftede afsendelsen af tilbuddet.]" : "[Brugeren annullerede afsendelsen af tilbuddet.]"),
  },
  confirm_send_quote_followup: {
    title: "Send opfølgning på tilbuddet?",
    confirmLabel: "Send opfølgning",
    rows: (d) => [
      ["Opfølgning", d.followup],
      ["Kunde", d.customer],
      ["Projekt", d.project],
      ["Til", d.to],
      ["Emne", d.subject],
      ["Tilbudssum ekskl. moms", formatDkk(d.totalExclVat)],
      ["Sendes via", d.from],
    ],
    body: (d) => d.body || null,
    outcome: (ok) => (ok ? "Du bekræftede afsendelsen af opfølgningen." : "Du annullerede opfølgningen."),
    note: (ok) => (ok ? "[Brugeren bekræftede afsendelsen af opfølgningen.]" : "[Brugeren annullerede opfølgningen.]"),
  },
  confirm_mark_quote_lost: {
    title: "Markér tilbuddet som tabt?",
    confirmLabel: "Markér som tabt",
    rows: (d) => [
      ["Kunde", d.customer],
      ["Projekt", d.project],
      ["Tilbudssum ekskl. moms", formatDkk(d.totalExclVat)],
      ["Status", d.status ? `${quoteStatusName(d.status)} → Afvist` : ""],
      ["Årsag", d.reason || "Ingen angivet"],
    ],
    body: () => null,
    outcome: (ok) => (ok ? "Du bekræftede, at tilbuddet er tabt." : "Du annullerede."),
    note: (ok) => (ok ? "[Brugeren bekræftede, at tilbuddet markeres som tabt.]" : "[Brugeren annullerede markeringen af tilbuddet som tabt.]"),
  },
  confirm_import_projects: {
    title: "Importér disse projekter?",
    confirmLabel: "Importér",
    rows: (d) => [
      ["Fil", d.fileName],
      ["Projekter", typeof d.projects === "number" ? `${d.projects} (importeres som afsluttede)` : ""],
      ["Linjeposter", typeof d.lineItems === "number" ? String(d.lineItems) : ""],
      ["Kunder", typeof d.newCustomers === "number" ? `${d.newCustomers} nye, ${d.existingCustomers || 0} findes allerede` : ""],
      ["Kolonner", d.mapping],
      ["Sprunget over", d.skippedRows ? `${d.skippedRows} rækker uden adresse` : ""],
      ["Bemærk", d.possibleDuplicates ? `${d.possibleDuplicates} adresser findes allerede på projekter; de importeres igen` : ""],
    ],
    body: (d) =>
      [
        ...(Array.isArray(d.sample)
          ? d.sample.map(
              (p) =>
                `${p.title}${p.type ? ` · ${p.type}` : ""}${typeof p.squareMeters === "number" ? ` · ${new Intl.NumberFormat("da-DK").format(p.squareMeters)} m²` : ""}` +
                `${typeof p.total === "number" ? ` · ${formatDkk(p.total)}` : ""}`,
            )
          : []),
        ...(Array.isArray(d.warnings) && d.warnings.length ? ["", ...d.warnings] : []),
      ].join("\n") || null,
    outcome: (ok) => (ok ? "Du bekræftede importen." : "Du annullerede importen."),
    note: (ok) => (ok ? "[Brugeren bekræftede importen af projekterne.]" : "[Brugeren annullerede importen af projekterne.]"),
  },
  confirm_record_actuals: {
    title: "Registrér faktiske tal?",
    confirmLabel: "Registrér",
    rows: (d) => [
      ["Linjepost", d.trade ? `${d.item} (${d.trade})` : d.item],
      ["Projekt", d.quoteVersion ? `${d.project || ""} · tilbud v${d.quoteVersion}`.replace(/^ · /, "") : d.project],
      ["Faktiske timer", d.hours ? `${formatChange(d.hours, formatHours, "Ikke registreret")}${typeof d.hours.estimated === "number" ? ` (estimat ${formatHours(d.hours.estimated)})` : ""}` : ""],
      [
        "Faktiske materialer",
        d.materials ? `${formatChange(d.materials, formatDkk, "Ikke registreret")}${typeof d.materials.estimated === "number" ? ` (estimat ${formatDkk(d.materials.estimated)})` : ""}` : "",
      ],
    ],
    body: () => null,
    outcome: (ok) => (ok ? "Du bekræftede registreringen." : "Du annullerede registreringen."),
    note: (ok) => (ok ? "[Brugeren bekræftede registreringen af de faktiske tal.]" : "[Brugeren annullerede registreringen af de faktiske tal.]"),
  },
  confirm_update_quote_status: {
    title: "Ændr tilbudsstatus?",
    confirmLabel: "Ændr status",
    rows: (d) => [
      ["Projekt", quoteLabel(d, d.version)],
      ["Adresse", d.address],
      ["Beløb", typeof d.amount === "number" ? `${formatDkk(d.amount)} ekskl. moms` : ""],
      ["Status", formatChange(d.status, quoteStatusName, "–")],
    ],
    body: () => null,
    outcome: (ok) => (ok ? "Du bekræftede ændringen af tilbudsstatus." : "Du annullerede ændringen."),
    note: (ok) => (ok ? "[Brugeren bekræftede ændringen af tilbudsstatus.]" : "[Brugeren annullerede ændringen af tilbudsstatus.]"),
  },
  confirm_update_quote_item: {
    title: "Opdater linjeposten?",
    confirmLabel: "Opdater",
    rows: (d) => [
      ["Linjepost", d.item],
      ["Projekt", quoteLabel(d, d.quoteVersion)],
      ["Tekst", d.description ? "Erstattes med teksten nedenfor" : ""],
      ["Fag", formatChange(d.trade, (v) => v, "Intet")],
      ["Timer", formatChange(d.estimatedHours, formatHours, "–")],
      ["Timepris", formatChange(d.hourlyRate, formatDkk, "–")],
      ["Materialer", formatChange(d.estimatedMaterials, formatDkk, "–")],
      ["Fast pris", formatChange(d.fixedPrice, formatDkk, "Ingen")],
      ["Linjetotal", d.lineTotal && d.lineTotal.from !== d.lineTotal.to ? formatChange(d.lineTotal, formatDkk, "–") : ""],
    ],
    body: (d) => d.description?.to || null,
    outcome: (ok) => (ok ? "Du bekræftede ændringen af linjeposten." : "Du annullerede ændringen."),
    note: (ok) => (ok ? "[Brugeren bekræftede ændringen af linjeposten.]" : "[Brugeren annullerede ændringen af linjeposten.]"),
  },
  confirm_delete_quote_item: {
    title: "Slet denne linjepost?",
    confirmLabel: "Slet linjepost",
    rows: (d) => [
      ["Linjepost", d.trade ? `${d.item} (${d.trade})` : d.item],
      ["Projekt", quoteLabel(d, d.quoteVersion)],
      ["Linjetotal", formatDkk(d.lineTotal)],
      ["Tilbuddets total", formatChange(d.quoteTotal, formatDkk, "–")],
      ["Tilbage", typeof d.remainingItems === "number" ? `${d.remainingItems} linjeposter` : ""],
    ],
    body: () => null,
    outcome: (ok) => (ok ? "Du bekræftede sletningen af linjeposten." : "Du annullerede sletningen."),
    note: (ok) => (ok ? "[Brugeren bekræftede sletningen af linjeposten.]" : "[Brugeren annullerede sletningen af linjeposten.]"),
  },
  confirm_link_invoice: {
    title: "Kobl fakturaen til projektet?",
    confirmLabel: "Kobl faktura",
    rows: (d) => [
      ["Projekt", d.project],
      ["Adresse", d.address],
      ["Projektets kunde", d.projectCustomer],
      ["Faktura", d.invoice?.number ? `Nr. ${d.invoice.number}` : ""],
      ["Fakturaens kunde", d.invoice?.customer],
      ["Beløb", typeof d.invoice?.amountInclVat === "number" ? `${formatDkk(d.invoice.amountInclVat)} inkl. moms` : ""],
      ["Fakturadato", formatDate(d.invoice?.invoiceDate)],
    ],
    body: () => null,
    outcome: (ok) => (ok ? "Du bekræftede koblingen." : "Du annullerede koblingen."),
    note: (ok) => (ok ? "[Brugeren bekræftede koblingen af fakturaen til projektet.]" : "[Brugeren annullerede koblingen af fakturaen til projektet.]"),
  },
  confirm_auto_link_invoices: {
    title: "Kobl fakturaer til projekter?",
    confirmLabel: "Kobl fakturaer",
    rows: (d) => [
      ["Koblinger", Array.isArray(d.links) ? String(d.links.length) : ""],
      ["Springes over", Array.isArray(d.ambiguousCustomers) && d.ambiguousCustomers.length ? `${d.ambiguousCustomers.join(", ")} (flere ufakturerede projekter)` : ""],
    ],
    body: (d) =>
      Array.isArray(d.links)
        ? d.links
            .map(
              (l) =>
                `${l.project} ← faktura ${l.invoiceNumber || "uden nr."}${l.customer ? ` (${l.customer})` : ""}` +
                `${typeof l.amountInclVat === "number" ? `, ${formatDkk(l.amountInclVat)}` : ""}${l.invoiceDate ? `, ${formatDate(l.invoiceDate)}` : ""}`,
            )
            .join("\n") || null
        : null,
    outcome: (ok) => (ok ? "Du bekræftede den automatiske kobling." : "Du annullerede koblingen."),
    note: (ok) => (ok ? "[Brugeren bekræftede den automatiske kobling af fakturaer til projekter.]" : "[Brugeren annullerede den automatiske kobling af fakturaer.]"),
  },
};
// Google-handlingerne har samme felter som Microsoft-modstykkerne; kun overskrift og note er anderledes.
CONFIRMATIONS.confirm_send_gmail = {
  ...CONFIRMATIONS.confirm_send,
  title: "Send denne mail via Gmail?",
  note: (ok) => (ok ? "[Brugeren bekræftede afsendelsen af mailen via Gmail.]" : "[Brugeren annullerede afsendelsen af mailen via Gmail.]"),
};
CONFIRMATIONS.confirm_create_google_event = {
  ...CONFIRMATIONS.confirm_create_event,
  title: "Opret denne begivenhed i Google Calendar?",
  note: (ok) => (ok ? "[Brugeren bekræftede oprettelsen af Google Calendar-begivenheden.]" : "[Brugeren annullerede oprettelsen af Google Calendar-begivenheden.]"),
};
CONFIRMATIONS.confirm_create_google_task = {
  ...CONFIRMATIONS.confirm_create_task,
  title: "Opret denne opgave i Google Tasks?",
  note: (ok) => (ok ? "[Brugeren bekræftede oprettelsen af Google Tasks-opgaven.]" : "[Brugeren annullerede oprettelsen af Google Tasks-opgaven.]"),
};

export function showConfirmation(turn, event) {
  const details = event.details || {};
  const kind = CONFIRMATIONS[event.type];
  // Titel og knaptekst er faste, eller (for generiske kort som e-Regnskabs) funktioner af detaljerne.
  const titleText = typeof kind.title === "function" ? kind.title(details) : kind.title;
  const box = document.createElement("div");
  box.className = "confirm";
  box.setAttribute("role", "group");
  box.setAttribute("aria-label", titleText);

  const title = document.createElement("h2");
  title.textContent = titleText;

  const list = document.createElement("dl");
  for (const [label, value] of kind.rows(details)) {
    const text = Array.isArray(value) ? value.join(", ") : value;
    if (!text) continue;
    const dt = document.createElement("dt");
    dt.textContent = label;
    const dd = document.createElement("dd");
    dd.textContent = text;
    list.append(dt, dd);
  }
  box.append(title, list);

  const bodyText = kind.body(details);
  if (bodyText) {
    const bodyPreview = document.createElement("div");
    bodyPreview.className = "body";
    bodyPreview.textContent = bodyText;
    box.append(bodyPreview);
  }

  const actions = document.createElement("div");
  actions.className = "actions";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "button secondary";
  cancel.textContent = "Annullér";
  const confirm = document.createElement("button");
  confirm.type = "button";
  confirm.className = "button";
  confirm.textContent = typeof kind.confirmLabel === "function" ? kind.confirmLabel(details) : kind.confirmLabel;
  actions.append(cancel, confirm);
  box.append(actions);

  messagesEl.appendChild(box);
  updateWelcome();
  scrollToBottom();
  setInputLocked(true);
  confirm.focus();

  const respond = async (confirmed) => {
    const outcome = document.createElement("p");
    outcome.className = "outcome";
    outcome.textContent = kind.outcome(confirmed);
    actions.replaceWith(outcome);
    setInputLocked(false);
    turn.notes.push(kind.note(confirmed));

    turn.needsBreak = true;
    turn.newBubble();
    const next = await streamInto(turn, "/api/chat/confirm", {
      confirmed,
      conversationId: state.currentId || undefined,
      messages: event.messages,
      pendingTool: event.pendingTool,
      toolResults: event.toolResults,
    });
    if (next !== "confirm") {
      setBusy(false);
      input.focus();
    }
  };
  confirm.addEventListener("click", () => respond(true), { once: true });
  cancel.addEventListener("click", () => respond(false), { once: true });
}

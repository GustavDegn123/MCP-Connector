// ---------- State ----------
let conversation = []; // tekst-historik der sendes til /api/chat
let currentId = null;
let conversations = [];
let me = null;
let busy = false;
let brandTitle = window.__ORG_THEME__?.companyName?.trim() || "G&A";
// Vedhæftet fil til næste besked: { status: "uploading" | "ready" | "error", name, info, error, controller }
let attachment = null;

const $ = (id) => document.getElementById(id);
const app = $("app");
const messagesEl = $("messages");
const scroller = $("scroller");
const form = $("form");
const input = $("input");
const sendButton = $("send");
const mobileQuery = window.matchMedia("(max-width: 767px)");

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// ---------- Markdown (letvægts, ingen eksterne libraries). Al tekst escapes før HTML bygges. ----------

function safeUrl(url) {
  try {
    const parsed = new URL(url, window.location.href);
    return ["http:", "https:", "mailto:"].includes(parsed.protocol) ? parsed.href : null;
  } catch {
    return null;
  }
}

function inlineFormatting(html) {
  return html
    .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "<strong>$1</strong>")
    .replace(/__(?=\S)([\s\S]*?\S)__/g, "<strong>$1</strong>")
    .replace(/(^|[^*\w])\*(?=\S)([^*\n]*?\S)\*(?!\*)/g, "$1<em>$2</em>")
    .replace(/(^|[^_\w])_(?=\S)([^_\n]*?\S)_(?![_\w])/g, "$1<em>$2</em>")
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "<del>$1</del>");
}

function renderInline(text) {
  const kept = [];
  const keep = (html) => `\u0000${kept.push(html) - 1}\u0000`;
  const link = (href, label) => keep(`<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`);
  let s = text.replace(/\u0000/g, "");
  s = s.replace(/`([^`\n]+)`/g, (_, code) => keep(`<code>${escapeHtml(code)}</code>`));
  s = s.replace(/\[([^\]\n]+)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g, (match, label, url) => {
    const href = safeUrl(url);
    return href ? link(href, inlineFormatting(escapeHtml(label))) : match;
  });
  s = s.replace(/\bhttps?:\/\/[^\s<>"'`]+[^\s<>"'`.,;:!?)\]]/g, (url) => {
    const href = safeUrl(url);
    return href ? link(href, escapeHtml(url)) : url;
  });
  s = inlineFormatting(escapeHtml(s));
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => kept[Number(i)]);
}

function splitRow(line) {
  return line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, "|"));
}

function renderTable(rows) {
  const [head, , ...body] = rows;
  const th = splitRow(head).map((c) => `<th>${renderInline(c)}</th>`).join("");
  const tr = body.map((row) => `<tr>${splitRow(row).map((c) => `<td>${renderInline(c)}</td>`).join("")}</tr>`).join("");
  return `<div class="table-wrap"><table><thead><tr>${th}</tr></thead><tbody>${tr}</tbody></table></div>`;
}

const FENCE = /^\s*(```|~~~)/;
const HEADING = /^(#{1,6})\s+(.*)$/;
const QUOTE = /^\s*>/;
const LIST_ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const isTableStart = (lines, i) => /^\s*\|/.test(lines[i]) && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1] ?? "");
// "27. sep 2026" må ikke blive til en nummereret liste: et tal ≠ 1 starter kun en liste,
// hvis næste linje også er et listepunkt, og det kan ikke afbryde et afsnit (som i CommonMark).
function isListStart(lines, i, interrupting) {
  const m = lines[i].match(LIST_ITEM);
  if (!m) return false;
  if (!/\d/.test(m[2])) return Boolean(m[3].trim());
  if (parseInt(m[2], 10) === 1) return true;
  return !interrupting && LIST_ITEM.test(lines[i + 1] ?? "");
}
const isBlockStart = (lines, i) =>
  FENCE.test(lines[i]) || HEADING.test(lines[i]) || QUOTE.test(lines[i]) || isListStart(lines, i, true) || RULE.test(lines[i]) || isTableStart(lines, i);

function renderBlocks(lines) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }

    // Kodeblok – også ufærdig under streaming
    const fence = line.match(FENCE);
    if (fence) {
      const code = [];
      i++;
      while (i < lines.length && !new RegExp(`^\\s*${fence[1]}\\s*$`).test(lines[i])) code.push(lines[i++]);
      i++;
      out.push(`<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`);
      continue;
    }

    const heading = line.match(HEADING);
    if (heading) {
      const tag = heading[1].length <= 2 ? "h3" : "h4";
      out.push(`<${tag}>${renderInline(heading[2])}</${tag}>`);
      i++;
      continue;
    }

    if (RULE.test(line)) { out.push("<hr>"); i++; continue; }

    // Blockquote → kort. Indholdet renderes rekursivt, så fed tekst, lister mm. virker inde i kortet.
    if (QUOTE.test(line)) {
      const inner = [];
      while (i < lines.length && QUOTE.test(lines[i])) inner.push(lines[i++].replace(/^\s*> ?/, ""));
      out.push(`<blockquote>${renderBlocks(inner)}</blockquote>`);
      continue;
    }

    if (isTableStart(lines, i)) {
      const rows = [];
      while (i < lines.length && /^\s*\|/.test(lines[i])) rows.push(lines[i++]);
      out.push(renderTable(rows));
      continue;
    }

    const item = isListStart(lines, i, false) && line.match(LIST_ITEM);
    if (item) {
      const ordered = /\d/.test(item[2]);
      const items = [];
      while (i < lines.length) {
        const m = lines[i].match(LIST_ITEM);
        if (m && /\d/.test(m[2]) === ordered) { items.push(m[3]); i++; continue; }
        // Indrykkede linjer hører til forrige punkt
        if (items.length && /^\s{2,}\S/.test(lines[i]) && !m) { items[items.length - 1] += `\n${lines[i].trim()}`; i++; continue; }
        break;
      }
      const tag = ordered ? "ol" : "ul";
      const start = ordered ? parseInt(item[2], 10) : 1;
      const lis = items.map((it) => `<li>${it.split("\n").map(renderInline).join("<br>")}</li>`).join("");
      out.push(`<${tag}${ordered && start !== 1 ? ` start="${start}"` : ""}>${lis}</${tag}>`);
      continue;
    }

    // Afsnit: enkelt linjeskift → <br>, tom linje → nyt afsnit
    const para = [lines[i++]];
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines, i)) para.push(lines[i++]);
    const isNote = para.length === 1 && /^\[(Brugeren|Venter)[^\]]*\]$/.test(para[0].trim());
    out.push(`<p${isNote ? ' class="note"' : ""}>${para.map(renderInline).join("<br>")}</p>`);
  }
  return out.join("");
}

function renderMarkdown(text) {
  return renderBlocks(text.replace(/\r\n?/g, "\n").split("\n"));
}

// ---------- Tekster ----------

const TOOL_LABELS = {
  list_messages: "Henter mails…",
  get_message: "Læser besked…",
  search_messages: "Søger i mails…",
  send_message: "Sender mail…",
  list_events: "Henter kalender…",
  get_event: "Læser begivenhed…",
  search_events: "Søger i kalender…",
  create_event: "Opretter begivenhed…",
  list_files: "Henter filer…",
  read_file: "Læser fil…",
  search_files: "Søger i filer…",
  upload_file: "Gemmer fil…",
  list_contacts: "Henter kontakter…",
  get_contact: "Henter kontaktinfo…",
  list_task_lists: "Henter opgavelister…",
  list_tasks: "Henter opgaver…",
  create_task: "Opretter opgave…",
  complete_task: "Fuldfører opgave…",
  list_sharepoint_sites: "Henter SharePoint-sites…",
  list_site_files: "Henter filer…",
  read_sharepoint_file: "Læser fil…",
  search_sharepoint: "Søger i SharePoint…",
  list_sharepoint_lists: "Henter lister…",
  read_sharepoint_list: "Læser listedata…",
  list_teams: "Henter Teams…",
  analyze_file: "Analyserer fil…",
  list_gmail: "Henter Gmail…",
  get_gmail: "Læser mail…",
  search_gmail: "Søger i Gmail…",
  send_gmail: "Sender mail…",
  list_google_events: "Henter Google Calendar…",
  get_google_event: "Henter begivenhed…",
  create_google_event: "Opretter begivenhed…",
  search_google_events: "Søger i kalender…",
  list_google_drive: "Henter Drive-filer…",
  read_google_doc: "Læser dokument…",
  search_google_drive: "Søger i Drive…",
  list_google_contacts: "Henter kontakter…",
  list_google_task_lists: "Henter opgavelister…",
  list_google_tasks: "Henter opgaver…",
  create_google_task: "Opretter opgave…",
  list_team_channels: "Henter kanaler…",
  read_teams_messages: "Læser Teams-beskeder…",
  list_chats: "Henter chats…",
  list_schemas: "Henter schemas…",
  list_tables: "Henter tabeller…",
  describe_table: "Læser tabelstruktur…",
  query_database: "Kører forespørgsel…",
  list_channels: "Henter Slack-kanaler…",
  read_slack_messages: "Læser Slack-beskeder…",
  search_slack: "Søger i Slack…",
  post_slack_message: "Sender Slack-besked…",
  list_repos: "Henter repos…",
  get_repo: "Henter repo…",
  list_issues: "Henter issues…",
  list_pull_requests: "Henter pull requests…",
  search_code: "Søger i kode…",
  create_issue: "Opretter issue…",
  read_webpage: "Læser webside…",
  search_webpage_links: "Finder links…",
  customer_summary: "Henter kundeprofil…",
  list_projects: "Henter sager…",
  get_project: "Henter sag…",
  create_project: "Opretter sag…",
  update_project: "Opdaterer sag…",
  list_project_customers: "Henter kunder…",
  create_project_customer: "Opretter kunde…",
  create_quote: "Opretter tilbud…",
  get_quote: "Henter tilbud…",
  compare_quote_to_actuals: "Sammenligner tilbud med faktiske tal…",
  get_project_type_stats: "Henter historik for projekttypen…",
  record_actuals: "Registrerer faktiske tal…",
  get_sync_status: "Tjekker sync-status…",
  list_synced_invoices: "Henter fakturaer fra regnskabet…",
  list_synced_contacts: "Henter kunder fra regnskabet…",
  get_invoice_details: "Henter faktura…",
  get_revenue_summary: "Beregner omsætning…",
  preview_import: "Læser filen og mapper kolonner…",
  confirm_import: "Importerer sager…",
  generate_quote_pdf: "Laver tilbuds-PDF…",
  update_quote_status: "Ændrer tilbudsstatus…",
  update_quote_item: "Opdaterer linjepost…",
  delete_quote_item: "Sletter linjepost…",
  get_unbilled_work: "Finder ufaktureret arbejde…",
  link_invoice_to_project: "Kobler faktura til sag…",
  auto_link_invoices: "Kobler fakturaer til sager…",
  search_everywhere: "Søger på tværs af dine systemer…",
  generate_presentation: "Laver præsentation…",
};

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

function formatAmount(value) {
  return new Intl.NumberFormat("da-DK", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value);
}

// Sager og tilbud: beløb i DKK, tidsmål i timer, datoer som YYYY-MM-DD.
const formatDkk = (value) => (typeof value === "number" ? `${formatAmount(value)} kr.` : "");
const formatHours = (value) => (typeof value === "number" ? `${new Intl.NumberFormat("da-DK", { maximumFractionDigits: 2 }).format(value)} t` : "");
const formatDate = (value) => (value ? new Intl.DateTimeFormat("da-DK", { dateStyle: "long" }).format(new Date(`${value}T12:00:00`)) : "");
const PROJECT_STATUS_NAMES = { ny: "Ny", tilbud_sendt: "Tilbud sendt", accepteret: "Accepteret", i_gang: "I gang", afsluttet: "Afsluttet", annulleret: "Annulleret" };
const projectStatusName = (status) => PROJECT_STATUS_NAMES[status] || status || "";
const QUOTE_STATUS_NAMES = { udkast: "Udkast", sendt: "Sendt", accepteret: "Accepteret", afvist: "Afvist" };
const quoteStatusName = (status) => QUOTE_STATUS_NAMES[status] || status || "";
// "Sag · tilbud v2" for kortene om tilbud og linjeposter.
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
  confirm_create_github_issue: {
    title: "Opret dette GitHub-issue?",
    confirmLabel: "Opret",
    rows: (d) => [["Repo", d.repo], ["Titel", d.title || "(ingen titel)"], ["Labels", Array.isArray(d.labels) ? d.labels.join(", ") : d.labels]],
    body: (d) => d.body || null,
    outcome: (ok) => (ok ? "Du bekræftede oprettelsen." : "Du annullerede oprettelsen."),
    note: (ok) => (ok ? "[Brugeren bekræftede oprettelsen af GitHub-issuet.]" : "[Brugeren annullerede oprettelsen af GitHub-issuet.]"),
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
    title: "Opret denne sag?",
    confirmLabel: "Opret sag",
    rows: (d) => [
      ["Titel", d.title],
      ["Kunde", d.customer],
      ["Adresse", d.address],
      ["Projekttype", d.type],
      ["Areal", typeof d.squareMeters === "number" ? `${new Intl.NumberFormat("da-DK").format(d.squareMeters)} m²` : ""],
      ["Deadline", formatDate(d.deadline)],
    ],
    body: (d) => d.notes || null,
    outcome: (ok) => (ok ? "Du bekræftede oprettelsen af sagen." : "Du annullerede oprettelsen."),
    note: (ok) => (ok ? "[Brugeren bekræftede oprettelsen af sagen.]" : "[Brugeren annullerede oprettelsen af sagen.]"),
  },
  confirm_update_project: {
    title: "Opdater denne sag?",
    confirmLabel: "Opdater",
    rows: (d) => [
      ["Sag", d.project],
      ["Status", formatChange(d.status, projectStatusName, "–")],
      ["Deadline", formatChange(d.deadline, formatDate, "Ingen")],
      ["Noter", d.notes ? (d.notes.to ? "Erstattes med teksten nedenfor" : "Fjernes") : ""],
    ],
    body: (d) => d.notes?.to || null,
    outcome: (ok) => (ok ? "Du bekræftede ændringen af sagen." : "Du annullerede ændringen."),
    note: (ok) => (ok ? "[Brugeren bekræftede ændringen af sagen.]" : "[Brugeren annullerede ændringen af sagen.]"),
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
    rows: (d) => [["Sag", d.project], ["Adresse", d.address], ["Timer i alt", formatHours(d.totalHours)], ["Total", formatDkk(d.total)]],
    body: (d) =>
      Array.isArray(d.lines)
        ? [
            ...d.lines.map(
              (l) =>
                `${l.description}${l.trade ? ` (${l.trade})` : ""}: ${formatHours(l.estimatedHours)} à ${formatDkk(l.hourlyRate)}` +
                `${l.estimatedMaterials ? ` + materialer ${formatDkk(l.estimatedMaterials)}` : ""} = ${formatDkk(l.lineTotal)}`,
            ),
            ...(d.notes ? ["", d.notes] : []),
          ].join("\n")
        : null,
    outcome: (ok) => (ok ? "Du bekræftede oprettelsen af tilbuddet." : "Du annullerede oprettelsen."),
    note: (ok) => (ok ? "[Brugeren bekræftede oprettelsen af tilbuddet.]" : "[Brugeren annullerede oprettelsen af tilbuddet.]"),
  },
  confirm_import_projects: {
    title: "Importér disse sager?",
    confirmLabel: "Importér",
    rows: (d) => [
      ["Fil", d.fileName],
      ["Sager", typeof d.projects === "number" ? `${d.projects} (importeres som afsluttede)` : ""],
      ["Linjeposter", typeof d.lineItems === "number" ? String(d.lineItems) : ""],
      ["Kunder", typeof d.newCustomers === "number" ? `${d.newCustomers} nye, ${d.existingCustomers || 0} findes allerede` : ""],
      ["Kolonner", d.mapping],
      ["Sprunget over", d.skippedRows ? `${d.skippedRows} rækker uden adresse` : ""],
      ["Bemærk", d.possibleDuplicates ? `${d.possibleDuplicates} adresser findes allerede på sager; de importeres igen` : ""],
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
    note: (ok) => (ok ? "[Brugeren bekræftede importen af sagerne.]" : "[Brugeren annullerede importen af sagerne.]"),
  },
  confirm_record_actuals: {
    title: "Registrér faktiske tal?",
    confirmLabel: "Registrér",
    rows: (d) => [
      ["Linjepost", d.trade ? `${d.item} (${d.trade})` : d.item],
      ["Sag", d.quoteVersion ? `${d.project || ""} · tilbud v${d.quoteVersion}`.replace(/^ · /, "") : d.project],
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
      ["Sag", quoteLabel(d, d.version)],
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
      ["Sag", quoteLabel(d, d.quoteVersion)],
      ["Tekst", d.description ? "Erstattes med teksten nedenfor" : ""],
      ["Fag", formatChange(d.trade, (v) => v, "Intet")],
      ["Timer", formatChange(d.estimatedHours, formatHours, "–")],
      ["Timepris", formatChange(d.hourlyRate, formatDkk, "–")],
      ["Materialer", formatChange(d.estimatedMaterials, formatDkk, "–")],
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
      ["Sag", quoteLabel(d, d.quoteVersion)],
      ["Linjetotal", formatDkk(d.lineTotal)],
      ["Tilbuddets total", formatChange(d.quoteTotal, formatDkk, "–")],
      ["Tilbage", typeof d.remainingItems === "number" ? `${d.remainingItems} linjeposter` : ""],
    ],
    body: () => null,
    outcome: (ok) => (ok ? "Du bekræftede sletningen af linjeposten." : "Du annullerede sletningen."),
    note: (ok) => (ok ? "[Brugeren bekræftede sletningen af linjeposten.]" : "[Brugeren annullerede sletningen af linjeposten.]"),
  },
  confirm_link_invoice: {
    title: "Kobl fakturaen til sagen?",
    confirmLabel: "Kobl faktura",
    rows: (d) => [
      ["Sag", d.project],
      ["Adresse", d.address],
      ["Sagens kunde", d.projectCustomer],
      ["Faktura", d.invoice?.number ? `Nr. ${d.invoice.number}` : ""],
      ["Fakturaens kunde", d.invoice?.customer],
      ["Beløb", typeof d.invoice?.amountInclVat === "number" ? `${formatDkk(d.invoice.amountInclVat)} inkl. moms` : ""],
      ["Fakturadato", formatDate(d.invoice?.invoiceDate)],
    ],
    body: () => null,
    outcome: (ok) => (ok ? "Du bekræftede koblingen." : "Du annullerede koblingen."),
    note: (ok) => (ok ? "[Brugeren bekræftede koblingen af fakturaen til sagen.]" : "[Brugeren annullerede koblingen af fakturaen til sagen.]"),
  },
  confirm_auto_link_invoices: {
    title: "Kobl fakturaer til sager?",
    confirmLabel: "Kobl fakturaer",
    rows: (d) => [
      ["Koblinger", Array.isArray(d.links) ? String(d.links.length) : ""],
      ["Springes over", Array.isArray(d.ambiguousCustomers) && d.ambiguousCustomers.length ? `${d.ambiguousCustomers.join(", ")} (flere ufakturerede sager)` : ""],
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
    note: (ok) => (ok ? "[Brugeren bekræftede den automatiske kobling af fakturaer til sager.]" : "[Brugeren annullerede den automatiske kobling af fakturaer.]"),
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
const DOTS = '<span class="dots" aria-hidden="true"><span></span><span></span><span></span></span>';
// Roterende statustekster, mens AI'en tænker uden at køre et tool.
const THINKING_LABELS = ["Analyserer dit spørgsmål...", "Finder den bedste tilgang...", "Forbereder svar..."];
const AFTER_TOOL_LABELS = ["Gennemgår resultatet...", "Finder den bedste tilgang...", "Forbereder svar..."];
const STATUS_ROTATE_MS = 2000;
const STATUS_FADE_MS = 300;
// Streaming: modtaget tekst vises i et jævnt tempo (udjævner netværksbursts) og renderes som markdown
// én gang per frame. Andel af efterslæbet der vises per frame, og mindste antal tegn per frame.
const REVEAL_CATCHUP = 0.12;
const REVEAL_MIN_CHARS = 2;
// Tager en markdown-render længere end dette (meget lange svar), renderes der højst hvert SLOW_RENDER_INTERVAL_MS.
const SLOW_RENDER_MS = 6;
const SLOW_RENDER_INTERVAL_MS = 100;
// Andel af afstanden til bunden der scrolles per frame, når chatten følger med under streaming.
const FOLLOW_EASE = 0.2;

// ---------- Småting: toast, scroll, input ----------

let toastTimer;
function toast(text, kind = "success") {
  const el = $("toast");
  el.className = `toast ${kind}`;
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 6000);
}

function isNearBottom() {
  return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
}
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

// Følger chatten bunden? Afgøres af brugerens egne scroll-handlinger, ikke af afstanden lige nu:
// et smooth scroll er undervejs i op til et par hundrede ms og ville ellers ligne "brugeren scrollede op".
let followBottom = true;
let userScrollAt = 0;
let followFrame = 0;
for (const type of ["wheel", "touchmove", "mousedown", "keydown"]) {
  scroller.addEventListener(type, (event) => {
    userScrollAt = Date.now();
    // Tydelig hensigt om at læse længere oppe: stop med at følge med det samme.
    if ((type === "wheel" && event.deltaY < 0) || (type === "keydown" && ["PageUp", "ArrowUp", "Home"].includes(event.key))) followBottom = false;
  }, { passive: true });
}
scroller.addEventListener("scroll", () => {
  if (Date.now() - userScrollAt < 1000) followBottom = isNearBottom();
  if (isNearBottom()) $("jump").hidden = true;
});

function scrollToBottom(smooth = true) {
  followBottom = true;
  scroller.scrollTo({ top: scroller.scrollHeight, behavior: smooth && !reducedMotion.matches ? "smooth" : "auto" });
  $("jump").hidden = true;
}

// Under streaming glider chatten med ned i takt med teksten: en eased bevægelse per frame, i stedet for
// gentagne scrollTo({ behavior: "smooth" }), som hver især genstarter animationen og får den til at hakke.
function noteNewContent() {
  if (!followBottom) {
    $("jump").hidden = false;
    return;
  }
  if (!followFrame) followFrame = requestAnimationFrame(followStep);
}

function followStep() {
  followFrame = 0;
  // Brugeren er i gang med at scrolle selv; vent til næste stykke tekst.
  if (!followBottom || Date.now() - userScrollAt < 300) return;
  const target = scroller.scrollHeight - scroller.clientHeight;
  const distance = target - scroller.scrollTop;
  if (distance < 1) return;
  scroller.scrollTop = reducedMotion.matches || distance < 2 ? target : scroller.scrollTop + Math.max(1, distance * FOLLOW_EASE);
  followFrame = requestAnimationFrame(followStep);
}
$("jump").addEventListener("click", () => scrollToBottom(true));

function setBusy(value) {
  busy = value;
  sendButton.disabled = value || input.disabled;
}
function setInputLocked(locked) {
  input.disabled = locked;
  $("attach").disabled = locked;
  sendButton.disabled = locked || busy;
}
function autoresize() {
  input.style.height = "auto";
  input.style.height = `${input.scrollHeight}px`;
}

// ---------- Beskeder ----------

function updateWelcome() {
  const empty = messagesEl.children.length === 0;
  $("welcome").hidden = !empty;
  messagesEl.hidden = empty;
}

// ---------- Handlinger på beskeder ----------

// Rå markdown per assistent-boble, til "Kopiér markdown".
const rawMarkdown = new WeakMap();

// Ikoner til handlingsknapperne (statisk SVG, ingen brugerdata).
const ACTION_ICONS = {
  copy: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>',
  markdown: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h4"/></svg>',
  regenerate: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/></svg>',
  edit: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16z"/><path d="M13.5 6.5l4 4"/></svg>',
};

function actionButton(icon, label, onClick) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "message-action";
  button.innerHTML = icon;
  button.title = label;
  button.setAttribute("aria-label", label);
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    onClick(button);
  });
  return button;
}

function showTip(button, text) {
  button.querySelector(".action-tip")?.remove();
  const tip = document.createElement("span");
  tip.className = "action-tip";
  tip.setAttribute("role", "status");
  tip.textContent = text;
  button.append(tip);
  setTimeout(() => tip.remove(), 1500);
}

async function copyText(button, text) {
  try {
    await navigator.clipboard.writeText(text);
    showTip(button, "Kopieret");
  } catch {
    showTip(button, "Kunne ikke kopiere");
  }
}

function addActions(el) {
  if (el.querySelector(":scope > .message-actions")) return;
  const bar = document.createElement("div");
  bar.className = "message-actions";
  bar.setAttribute("role", "toolbar");
  if (el.classList.contains("assistant")) {
    bar.setAttribute("aria-label", "Handlinger for svaret");
    bar.append(
      actionButton(ACTION_ICONS.copy, "Kopiér", (b) => copyText(b, el.querySelector(".content").innerText.trim())),
      actionButton(ACTION_ICONS.markdown, "Kopiér markdown", (b) => copyText(b, rawMarkdown.get(el) ?? "")),
      actionButton(ACTION_ICONS.regenerate, "Regenerér", () => regenerate(el)),
    );
  } else {
    bar.setAttribute("aria-label", "Handlinger for beskeden");
    bar.append(actionButton(ACTION_ICONS.edit, "Redigér", () => startEdit(el)));
  }
  el.prepend(bar);
}

// Brugerens besked, som et assistent-svar hører til: nærmeste bruger-boble før svaret.
function userBubbleBefore(el) {
  for (let node = el.previousElementSibling; node; node = node.previousElementSibling) {
    if (node.matches(".message.user")) return node;
  }
  return null;
}

// Sender en bruger-besked igen fra dens plads i samtalen: alt fra beskeden og frem erstattes.
function resendFrom(userEl, text) {
  if (blockedWhileBusy()) return;
  const index = Number(userEl?.dataset.index);
  if (!userEl || !Number.isInteger(index) || conversation[index]?.role !== "user") {
    toast("Beskeden kan ikke sendes igen.", "error");
    return;
  }
  if (conversation.slice(index + 1).some((m) => m.role === "user") && !confirm("De efterfølgende beskeder i samtalen bliver fjernet. Fortsæt?")) return;
  conversation = conversation.slice(0, index);
  for (let node = userEl; node; ) {
    const next = node.nextElementSibling;
    node.remove();
    node = next;
  }
  send(text, { attach: false });
}

function regenerate(assistantEl) {
  const userEl = userBubbleBefore(assistantEl);
  const index = Number(userEl?.dataset.index);
  resendFrom(userEl, conversation[index]?.content ?? "");
}

function startEdit(el) {
  if (blockedWhileBusy() || el.classList.contains("editing")) return;
  const original = conversation[Number(el.dataset.index)]?.content ?? el.querySelector(".text")?.textContent ?? "";
  const field = document.createElement("textarea");
  field.className = "edit-input";
  field.value = original;
  field.rows = 1;
  field.setAttribute("aria-label", "Redigér besked");
  const hint = document.createElement("small");
  hint.className = "edit-hint";
  hint.textContent = "Enter sender · Esc annullerer";
  const saved = [...el.childNodes];
  el.classList.add("editing");
  el.replaceChildren(field, hint);
  const fit = () => {
    field.style.height = "auto";
    field.style.height = `${field.scrollHeight}px`;
  };
  fit();
  field.focus();
  field.setSelectionRange(field.value.length, field.value.length);

  const cancel = () => {
    el.classList.remove("editing");
    el.replaceChildren(...saved);
  };
  field.addEventListener("input", fit);
  field.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      cancel();
    } else if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      const text = field.value.trim();
      if (!text) return;
      cancel();
      resendFrom(el, text);
    }
  });
  field.addEventListener("blur", () => {
    if (el.isConnected && el.classList.contains("editing")) cancel();
  });
}

// Touch-enheder har ingen hover: et tryk på boblen viser/skjuler handlingerne.
const canHover = window.matchMedia("(hover: hover)");
messagesEl.addEventListener("click", (event) => {
  if (canHover.matches || event.target.closest("a, button, textarea, .message-actions")) return;
  const bubble = event.target.closest(".message.user, .message.assistant");
  for (const open of messagesEl.querySelectorAll(".message.actions-open")) if (open !== bubble) open.classList.remove("actions-open");
  bubble?.classList.toggle("actions-open");
});

// index: brugerbeskedens plads i conversation (bruges til regenerér/redigér).
// Kilde-badges og hurtighandlinger under et assistent-svar.
function addMeta(el, { sources = [], actions = [], artifacts: refs = [] }) {
  el.querySelector(":scope > .message-meta")?.remove();
  const badges = sources.filter((s) => CONNECTOR_META[s]);
  const buttons = actions.filter((a) => a.type === "tool_call" || (a.type === "external_link" && safeActionUrl(a.payload?.url)));
  if (!badges.length && !buttons.length && !refs.length) return;

  const meta = document.createElement("div");
  meta.className = "message-meta";
  if (refs.length) {
    const cards = document.createElement("div");
    cards.className = "artifact-cards";
    for (const ref of refs) cards.append(artifacts.card(ref));
    meta.append(cards);
  }
  if (badges.length) {
    const row = document.createElement("div");
    row.className = "sources";
    row.setAttribute("aria-label", "Kilder");
    for (const key of badges) {
      const badge = document.createElement("span");
      badge.className = "source-badge";
      badge.append(connectorIcon(key, 14), CONNECTOR_META[key].name);
      row.append(badge);
    }
    meta.append(row);
  }
  if (buttons.length) {
    const row = document.createElement("div");
    row.className = "quick-actions";
    for (const action of buttons) {
      if (action.type === "external_link") {
        const link = document.createElement("a");
        link.className = "quick-action";
        link.href = safeActionUrl(action.payload.url);
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = action.label;
        row.append(link);
      } else {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "quick-action primary";
        button.textContent = action.label;
        button.addEventListener("click", () => runAction(action));
        row.append(button);
      }
    }
    meta.append(row);
  }
  el.append(meta);
}

// tool_call-handling: knappens tekst sendes som brugerens besked, og serveren viser bekræftelseskortet for toolet.
async function runAction(action) {
  if (busy || input.disabled) return;
  const userMessage = { role: "user", content: action.label };
  const history = conversation.map(({ role, content }) => ({ role, content }));
  conversation.push(userMessage);
  const userEl = addMessage("user", action.label, conversation.length - 1);
  setBusy(true);
  const turn = createTurn({ userIndex: conversation.length - 1, userEl });
  const outcome = await streamInto(turn, "/api/chat/action", {
    conversationId: currentId || undefined,
    messages: history,
    label: action.label,
    action: action.payload,
  });
  if (outcome !== "confirm") {
    setBusy(false);
    if (!mobileQuery.matches) input.focus();
  }
}

function addMessage(role, content, index) {
  const el = document.createElement("div");
  el.className = `message ${role}`;
  if (role === "assistant") {
    el.innerHTML = `<div class="content md">${renderMarkdown(content)}</div>`;
    if (/<(table|blockquote)/.test(el.innerHTML)) el.classList.add("wide");
    rawMarkdown.set(el, content);
  } else {
    // Teksten ligger i sit eget element, så toolbaren ikke bliver en del af den.
    const text = document.createElement("span");
    text.className = "text";
    text.textContent = content;
    el.append(text);
    if (index !== undefined) el.dataset.index = String(index);
  }
  if (role === "assistant" || index !== undefined) addActions(el);
  messagesEl.appendChild(el);
  updateWelcome();
  return el;
}

function addError(text, { loginLink = false, parent = messagesEl } = {}) {
  const el = document.createElement("div");
  el.className = parent === messagesEl ? "message error" : "message error inline";
  el.textContent = text;
  if (loginLink) {
    el.append(" ");
    const link = document.createElement("a");
    link.href = "/login";
    link.textContent = "Log ind igen";
    el.appendChild(link);
  }
  parent.appendChild(el);
  updateWelcome();
  scrollToBottom();
}

// Ét svar fra assistenten; kan fylde flere bobler, hvis en bekræftelse ligger midt i.
function createTurn({ userIndex, userEl }) {
  const turn = { text: "", notes: [], needsBreak: false, activeTools: 0, userIndex, userEl };

  turn.newBubble = () => {
    const el = document.createElement("div");
    el.className = "message assistant";
    el.setAttribute("aria-busy", "true");
    const content = document.createElement("div");
    content.className = "content md";
    const status = document.createElement("div");
    status.className = "status";
    el.append(content, status);
    messagesEl.appendChild(el);
    // text: modtaget; shown: hvor meget af den der er vist; painted: hvor meget der står i DOM'en.
    turn.bubble = { el, content, status, text: "", shown: 0, painted: 0, lastPaint: 0, slow: false, closing: false, frame: 0, rotateTimer: 0 };
    turn.setStatus(""); // tænke-indikator, indtil første token kommer
    updateWelcome();
    scrollToBottom();
  };

  function stopRotation(bubble) {
    clearInterval(bubble.rotateTimer);
    bubble.rotateTimer = 0;
  }

  // null skjuler status; en tekst vises fast (tool-kald); "" giver roterende tænke-tekster.
  turn.setStatus = (label) => {
    const bubble = turn.bubble;
    const { status } = bubble;
    stopRotation(bubble);
    if (label === null) {
      status.hidden = true;
      status.textContent = "";
      return;
    }
    status.hidden = false;
    status.innerHTML = DOTS;
    const text = document.createElement("span");
    text.className = "status-text";
    status.append(text);
    if (label) {
      text.textContent = label;
      return;
    }
    const labels = turn.usedTools ? AFTER_TOOL_LABELS : THINKING_LABELS;
    let index = 0;
    text.textContent = labels[0];
    bubble.rotateTimer = setInterval(() => {
      text.classList.add("fading");
      setTimeout(() => {
        index = (index + 1) % labels.length;
        text.textContent = labels[index];
        text.classList.remove("fading");
      }, STATUS_FADE_MS);
    }, STATUS_ROTATE_MS);
  };

  // Markdown af det viste. Under streaming lukkes en åben **fed** eller `kode` i sidste linje midlertidigt,
  // så formateringen vises med det samme i stedet for at springe på plads, når den lukkes.
  function paint(bubble, final) {
    let text = bubble.text.slice(0, bubble.shown).replace(/^\s+/, "");
    if (!final) {
      const lastLine = text.slice(text.lastIndexOf("\n") + 1);
      // Ikke inde i en kodeblok: der er backticks og stjerner bare tekst.
      const inFence = (text.match(/^\s*(```|~~~)/gm) || []).length % 2 === 1;
      // En tabel vises først, når header og separator-linje er komplette; ellers står den som rå |-tekst og hopper.
      const block = text.slice(text.lastIndexOf("\n\n") + 1);
      const tableStart = block.search(/^\s*\|/m);
      if (!inFence && tableStart !== -1 && !/^\s*\|.*\n\s*\|?\s*:?-{3,}[-|:\s]*\n/m.test(block.slice(tableStart))) {
        text = text.slice(0, text.length - block.length + tableStart).replace(/\s+$/, "");
      } else if (!inFence) {
        const code = (lastLine.match(/`/g) || []).length % 2 === 1;
        if (code) text += "`";
        else if ((lastLine.match(/\*\*/g) || []).length % 2 === 1 && !/\*\*\s*$/.test(lastLine)) text += "**";
      }
    }
    const started = performance.now();
    bubble.content.innerHTML = renderMarkdown(text);
    bubble.slow = performance.now() - started > SLOW_RENDER_MS;
    bubble.lastPaint = performance.now();
    bubble.painted = bubble.shown;
    bubble.el.classList.toggle("wide", /<(table|blockquote)/.test(bubble.content.innerHTML));
    if (!final && text) addCursor(bubble.content);
  }

  // Cursoren sættes ind sidst i det sidste tekst-element (afsnit, punkt, overskrift eller kode).
  function addCursor(content) {
    let node = content.lastElementChild;
    while (node && /^(UL|OL|BLOCKQUOTE)$/.test(node.tagName) && node.lastElementChild) node = node.lastElementChild;
    if (node?.tagName === "PRE") node = node.querySelector("code") || node;
    const cursor = document.createElement("span");
    cursor.className = "stream-cursor";
    cursor.setAttribute("aria-hidden", "true");
    (node && /^(P|LI|H3|H4|CODE|PRE)$/.test(node.tagName) ? node : content).append(cursor);
  }

  function schedule(bubble) {
    if (!bubble.frame) bubble.frame = requestAnimationFrame(() => tick(bubble));
  }

  // Én DOM-opdatering per frame: vis lidt mere af den modtagne tekst og render den som markdown.
  function tick(bubble) {
    bubble.frame = 0;
    if (!bubble.el.isConnected) return;
    const length = bubble.text.length;
    if (bubble.shown < length) {
      const backlog = length - bubble.shown;
      const step = reducedMotion.matches ? backlog : Math.max(REVEAL_MIN_CHARS, Math.ceil(backlog * REVEAL_CATCHUP));
      bubble.shown = Math.min(length, bubble.shown + step);
      // Klip ikke et emoji (surrogatpar) over.
      const code = bubble.text.charCodeAt(bubble.shown - 1);
      if (bubble.shown < length && code >= 0xd800 && code <= 0xdbff) bubble.shown++;
    }
    if (bubble.closing && bubble.shown === length) {
      finish(bubble);
      return;
    }
    if (bubble.painted !== bubble.shown && (!bubble.slow || performance.now() - bubble.lastPaint >= SLOW_RENDER_INTERVAL_MS)) {
      paint(bubble, false);
      noteNewContent();
    }
    if (bubble.shown < length || bubble.painted !== bubble.shown) schedule(bubble);
  }

  // Den endelige render, når al tekst er vist: uden cursor og uden midlertidigt lukket formatering.
  function finish(bubble) {
    cancelAnimationFrame(bubble.frame);
    bubble.frame = 0;
    bubble.shown = bubble.text.length;
    paint(bubble, true);
    bubble.el.removeAttribute("aria-busy");
    noteNewContent();
  }

  turn.appendText = (text) => {
    if (!text) return;
    if (turn.needsBreak && turn.text) text = `\n\n${text.replace(/^\s+/, "")}`;
    turn.needsBreak = false;
    turn.text += text;
    const bubble = turn.bubble;
    bubble.text += text;
    if (turn.activeTools === 0 && !bubble.status.hidden) turn.setStatus(null);
    schedule(bubble);
  };

  // Tool-kald og -resultater: teksten der allerede er modtaget, skrives færdig i sit eget tempo.
  turn.renderNow = () => {
    if (turn.bubble.text) schedule(turn.bubble);
  };

  // Lukker den aktuelle boble; en tom boble uden tekst fjernes helt. Resten af teksten skrives færdig,
  // før den endelige render, så slutningen af svaret ikke popper ind på én gang.
  turn.closeBubble = () => {
    const bubble = turn.bubble;
    const { el, text } = bubble;
    stopRotation(bubble);
    if (!text.trim()) {
      cancelAnimationFrame(bubble.frame);
      el.remove();
    } else {
      bubble.closing = true;
      turn.setStatus(null);
      rawMarkdown.set(el, text.trim());
      addActions(el);
      if (reducedMotion.matches || bubble.shown === text.length) finish(bubble);
      else schedule(bubble);
    }
    updateWelcome();
  };

  turn.newBubble();
  return turn;
}

async function* readEvents(res) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let boundary;
    while ((boundary = buffer.indexOf("\n\n")) !== -1) {
      const raw = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const data = raw
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart())
        .join("\n");
      if (data) yield JSON.parse(data);
    }
  }
}

// Kører én streamende request. Returnerer "done", "confirm" eller "error".
async function streamInto(turn, url, body) {
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    return failTurn(turn, "Kunne ikke få forbindelse til serveren. Tjek din internetforbindelse og prøv igen.");
  }

  if (!res.ok || !res.body) {
    const data = await res.json().catch(() => ({}));
    return failTurn(turn, data.error || `Noget gik galt (${res.status}).`, { loginLink: res.status === 401 });
  }

  const events = readEvents(res);
  try {
    while (true) {
      const { value: event, done } = await events.next();
      if (done) break;
      switch (event.type) {
        case "text_delta":
          turn.appendText(event.text);
          break;
        case "tool_start":
          turn.renderNow();
          turn.activeTools++;
          turn.usedTools = true;
          turn.setStatus(TOOL_LABELS[event.tool] || "Arbejder…");
          noteNewContent();
          break;
        case "tool_result":
          turn.renderNow();
          turn.activeTools = Math.max(0, turn.activeTools - 1);
          turn.needsBreak = true;
          // Tænke-teksterne bliver stående, indtil næste runde begynder at streame tekst.
          if (turn.activeTools === 0) turn.setStatus("");
          break;
        // Efter en bekræftelse starter serveren forfra; det, turen allerede har, beholdes.
        case "artifact":
          // Panelet åbner med det samme; kortet i svaret tilføjes, når svaret er færdigt.
          artifacts.add(event.artifact);
          turn.artifacts = [...(turn.artifacts || []), { id: event.artifact.id, title: event.artifact.title, type: event.artifact.type, version: event.artifact.version }];
          break;
        case "sources":
          turn.sources = [...new Set([...(turn.sources || []), ...event.sources])];
          break;
        case "actions": {
          const known = new Set((turn.actions || []).map((a) => a.label));
          turn.actions = [...(turn.actions || []), ...event.actions.filter((a) => !known.has(a.label))];
          break;
        }
        case "conversation":
          onConversationSaved(event);
          break;
        case "title":
          onTitle(event);
          break;
        case "save_error":
          toast(event.message, "error");
          break;
        case "confirm_send":
        case "confirm_create_event":
        case "confirm_slack_post":
        case "confirm_upload_file":
        case "confirm_create_task":
        case "confirm_complete_task":
        case "confirm_send_gmail":
        case "confirm_create_google_event":
        case "confirm_create_google_task":
        case "confirm_create_github_issue":
        case "confirm_create_economic_draft":
        case "confirm_book_economic_invoice":
        case "confirm_create_dinero_invoice":
        case "confirm_create_dinero_contact":
        case "confirm_payment_reminder":
        case "confirm_create_project":
        case "confirm_update_project":
        case "confirm_create_project_customer":
        case "confirm_create_quote":
        case "confirm_record_actuals":
        case "confirm_import_projects":
        case "confirm_update_quote_status":
        case "confirm_update_quote_item":
        case "confirm_delete_quote_item":
        case "confirm_link_invoice":
        case "confirm_auto_link_invoices":
          turn.closeBubble();
          showConfirmation(turn, event);
          return "confirm";
        case "done":
          await finishTurn(turn);
          // Serveren kan sende en AI-genereret titel efter "done"; den læses i baggrunden.
          readLateEvents(events);
          return "done";
        case "error":
          return failTurn(turn, event.message);
      }
    }
  } catch {
    return failTurn(turn, "Forbindelsen blev afbrudt. Prøv igen.");
  }
  return failTurn(turn, "Svaret blev afbrudt, før det var færdigt. Prøv igen.");
}

async function readLateEvents(events) {
  try {
    while (true) {
      const { value: event, done } = await events.next();
      if (done) return;
      if (event.type === "title") onTitle(event);
    }
  } catch {}
}

// Lokal kopi af historikken, hvis den gemte version ikke kan hentes.
function historyText(turn) {
  return [turn.text.trim(), ...turn.notes].filter(Boolean).join("\n\n");
}

// Serveren gemmer samtalen; den gemte version er sandheden for historikken der sendes næste gang.
async function syncConversation(fallback) {
  if (currentId) {
    try {
      const res = await fetch(`/api/conversations/${encodeURIComponent(currentId)}`);
      if (res.ok) {
        conversation = (await res.json()).messages;
        return;
      }
    } catch {}
  }
  fallback();
}

async function finishTurn(turn) {
  turn.closeBubble();
  if (!turn.text.trim()) addMessage("assistant", "(tomt svar)");
  // Kilder og handlinger fra hele turen (også før en bekræftelse) vises under det sidste svar.
  const last = turn.bubble.el.isConnected ? turn.bubble.el : [...messagesEl.querySelectorAll(".message.assistant")].at(-1);
  if (last) addMeta(last, turn);
  await syncConversation(() => conversation.push({ role: "assistant", content: historyText(turn) || "(tomt svar)" }));
}

function failTurn(turn, message, options) {
  if (turn.bubble.text.trim()) {
    // Det delvise svar er gemt på serveren og beholdes i historikken.
    addError(message, { ...options, parent: turn.bubble.el });
    turn.closeBubble();
    syncConversation(() => conversation.push({ role: "assistant", content: historyText(turn) }));
  } else if (historyText(turn)) {
    // Efter en bekræftelse: handlingen kan være udført, så brugerens besked må ikke fjernes.
    turn.closeBubble();
    syncConversation(() => conversation.push({ role: "assistant", content: historyText(turn) }));
    addError(message, options);
  } else {
    turn.closeBubble();
    // Beskeden fjernes fra historikken, så næste forsøg ikke sender den to gange.
    if (conversation.length === turn.userIndex + 1) conversation.pop();
    // Beskeden er ikke en del af samtalen længere og kan derfor ikke redigeres eller sendes igen herfra.
    if (turn.userEl) {
      delete turn.userEl.dataset.index;
      turn.userEl.querySelector(":scope > .message-actions")?.remove();
    }
    addError(message, options);
  }
  return "error";
}

function showConfirmation(turn, event) {
  const details = event.details || {};
  const kind = CONFIRMATIONS[event.type];
  const box = document.createElement("div");
  box.className = "confirm";
  box.setAttribute("role", "group");
  box.setAttribute("aria-label", kind.title);

  const title = document.createElement("h2");
  title.textContent = kind.title;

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
  confirm.textContent = kind.confirmLabel;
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
      conversationId: currentId || undefined,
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

// attach: false ved regenerér/redigér, så en fil der ligger klar i feltet ikke kommer med.
async function send(textOverride, { attach = true } = {}) {
  if (busy || input.disabled) return;
  if (attachment?.status === "uploading") {
    toast("Vent til filen er uploadet.", "error");
    return;
  }
  const file = attach && attachment?.status === "ready" ? attachment : null;
  // En fil kan sendes uden tekst; så beder vi om en generel analyse.
  const text = (textOverride ?? input.value).trim() || (file ? "Analysér denne fil." : "");
  if (!text) return;

  if (textOverride === undefined) {
    input.value = "";
    autoresize();
  }
  if (file) {
    addFileCard(file);
    clearAttachment();
  }
  const userMessage = { role: "user", content: text };
  conversation.push(userMessage);
  const userEl = addMessage("user", text, conversation.length - 1);

  setBusy(true);
  const turn = createTurn({ userIndex: conversation.length - 1, userEl });
  const outcome = await streamInto(turn, "/api/chat", {
    conversationId: currentId || undefined,
    messages: conversation,
    fileId: file?.info.fileId,
  });
  // Fejlede beskeden helt, får brugeren filen tilbage, så næste forsøg også har den med.
  if (outcome === "error" && file && !conversation.includes(userMessage) && !attachment) {
    attachment = file;
    renderAttachment();
  }
  // Ved bekræftelse forbliver chatten optaget, indtil brugeren har svaret.
  if (outcome !== "confirm") {
    setBusy(false);
    if (!mobileQuery.matches) input.focus();
  }
}

// ---------- Fil-upload ----------

const FILE_ICONS = {
  table: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M3 15h18M10 4v16"/></svg>',
  text: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h6"/></svg>',
};
const fileIcon = (name) => (/\.(csv|xlsx?)$/i.test(name) ? FILE_ICONS.table : FILE_ICONS.text);

function describeFile(info) {
  if (info.textLength !== undefined) return `Tekst · ${info.textLength.toLocaleString("da-DK")} tegn`;
  const rows = info.sheets.reduce((sum, s) => sum + s.rowCount, 0);
  const parts = [`${rows.toLocaleString("da-DK")} ${rows === 1 ? "række" : "rækker"}`];
  if (info.sheets.length > 1) parts.push(`${info.sheets.length} ark`);
  return parts.join(" · ");
}

function renderAttachment() {
  const bar = $("attachment-bar");
  bar.replaceChildren();
  bar.hidden = !attachment;
  if (!attachment) return;

  const chip = document.createElement("div");
  chip.className = `attachment${attachment.status === "error" ? " error" : ""}`;
  const icon = document.createElement("span");
  icon.innerHTML = fileIcon(attachment.name);
  icon.setAttribute("aria-hidden", "true");
  const name = document.createElement("span");
  name.className = "attachment-name";
  name.textContent = attachment.name;
  name.title = attachment.name;
  const meta = document.createElement("span");
  meta.className = "attachment-meta";
  if (attachment.status === "uploading") meta.innerHTML = `Uploader ${DOTS}`;
  else if (attachment.status === "error") meta.textContent = attachment.error;
  else meta.textContent = describeFile(attachment.info);
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "attachment-remove";
  remove.setAttribute("aria-label", "Fjern fil");
  remove.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
  remove.addEventListener("click", () => {
    clearAttachment();
    input.focus();
  });
  chip.append(icon, name, meta, remove);
  bar.append(chip);
}

function clearAttachment() {
  attachment?.controller?.abort();
  attachment = null;
  renderAttachment();
}

async function uploadFile(file) {
  clearAttachment();
  if (file.size > 10 * 1024 * 1024) {
    attachment = { status: "error", name: file.name, error: "Filen er for stor (max 10 MB)" };
    renderAttachment();
    return;
  }
  const current = { status: "uploading", name: file.name, controller: new AbortController() };
  attachment = current;
  renderAttachment();

  const body = new FormData();
  body.append("file", file);
  try {
    const res = await fetch("/api/upload", { method: "POST", body, signal: current.controller.signal });
    const data = await res.json().catch(() => ({}));
    if (attachment !== current) return;
    if (!res.ok) throw new Error(data.error || `Upload fejlede (${res.status})`);
    Object.assign(current, { status: "ready", info: data, controller: null });
  } catch (err) {
    if (attachment !== current || err.name === "AbortError") return;
    Object.assign(current, { status: "error", error: err.message || "Upload fejlede", controller: null });
  }
  renderAttachment();
}

function addFileCard(file) {
  const card = document.createElement("div");
  card.className = "file-card";
  const icon = document.createElement("span");
  icon.className = "file-card-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.innerHTML = fileIcon(file.name);
  const text = document.createElement("div");
  text.className = "file-card-text";
  const name = document.createElement("span");
  name.className = "file-card-name";
  name.textContent = file.name;
  const meta = document.createElement("span");
  meta.className = "file-card-meta";
  meta.textContent = describeFile(file.info);
  text.append(name, meta);
  card.append(icon, text);
  messagesEl.appendChild(card);
  updateWelcome();
}

// ---------- Samtaler ----------

const dayFormat = new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short" });
const dayYearFormat = new Intl.DateTimeFormat("da-DK", { day: "numeric", month: "short", year: "numeric" });
function relativeDate(value) {
  const date = new Date(value);
  const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((startOfDay(new Date()) - startOfDay(date)) / 86_400_000);
  if (days <= 0) return "I dag";
  if (days === 1) return "I går";
  const format = date.getFullYear() === new Date().getFullYear() ? dayFormat : dayYearFormat;
  return format.format(date).replace(/\.$/, "").replace(/\.(\s\d{4})$/, "$1");
}

// ---------- Søgning ----------

const SEARCH_DEBOUNCE_MS = 300;
let search = null; // { query, results } mens en søgning er aktiv; null viser den normale liste
let searchTimer = 0;
let searchController = null;

// Tekst med søgeordene markeret i <mark>; bygges som DOM-noder, aldrig som HTML.
function highlight(text, query) {
  const terms = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))];
  const fragment = document.createDocumentFragment();
  if (!terms.length) {
    fragment.append(text);
    return fragment;
  }
  const pattern = new RegExp(`(${terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "gi");
  for (const part of text.split(pattern)) {
    if (!part) continue;
    if (terms.includes(part.toLowerCase())) fragment.append(Object.assign(document.createElement("mark"), { textContent: part }));
    else fragment.append(part);
  }
  return fragment;
}

function renderSearchResults() {
  const { query, results, loading } = search;
  $("history-title").textContent = loading && !results ? "Søger…" : "Søgeresultater";
  const list = $("conversation-list");
  list.classList.add("search-results");
  list.replaceChildren(
    ...(results || []).map((r) => {
      const li = document.createElement("li");
      li.className = r.id === currentId ? "conversation-item active" : "conversation-item";
      const open = document.createElement("button");
      open.type = "button";
      open.className = "conversation-open";
      if (r.id === currentId) open.setAttribute("aria-current", "page");
      const strong = document.createElement("strong");
      strong.append(highlight(r.title, query));
      const snippet = document.createElement("span");
      snippet.className = "snippet";
      snippet.append(highlight(r.snippet, query));
      const small = document.createElement("small");
      small.textContent = relativeDate(r.updatedAt);
      open.append(strong, ...(r.snippet ? [snippet] : []), small);
      open.addEventListener("click", () => openConversation(r.id));
      li.append(open);
      return li;
    }),
  );
  const empty = $("list-empty");
  empty.textContent = search.error || `Ingen samtaler matcher "${query}".`;
  empty.hidden = !results || results.length > 0;
}

async function runSearch(query) {
  searchController?.abort();
  const controller = new AbortController();
  searchController = controller;
  try {
    const res = await fetch(`/api/conversations/search?q=${encodeURIComponent(query)}`, { signal: controller.signal });
    if (res.status === 401) return void (window.location.href = "/login");
    if (!res.ok) throw new Error();
    const data = await res.json();
    if (searchController !== controller || search?.query !== query) return;
    search = { query, results: data.results };
  } catch (err) {
    if (err.name === "AbortError" || searchController !== controller || search?.query !== query) return;
    search = { query, results: [], error: "Søgningen fejlede. Prøv igen." };
  }
  renderConversationList();
}

function onSearchInput() {
  const query = $("search").value.trim();
  $("search-clear").hidden = !$("search").value;
  clearTimeout(searchTimer);
  if (!query) return closeSearch({ keepFocus: true });
  // Tidligere resultater bliver stående, indtil de nye er hentet.
  search = { query, results: search?.results ?? null, loading: true };
  renderConversationList();
  searchTimer = setTimeout(() => runSearch(query), SEARCH_DEBOUNCE_MS);
}

function closeSearch({ keepFocus = false } = {}) {
  clearTimeout(searchTimer);
  searchController?.abort();
  searchController = null;
  const wasActive = search !== null || $("search").value;
  search = null;
  $("search").value = "";
  $("search-clear").hidden = true;
  if (wasActive) renderConversationList();
  if (!keepFocus) $("search").blur();
}

$("search").addEventListener("input", onSearchInput);
$("search").addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    closeSearch();
  }
});
$("search-clear").addEventListener("click", () => {
  closeSearch({ keepFocus: true });
  $("search").focus();
});

function renderConversationList() {
  if (search) return renderSearchResults();
  $("history-title").textContent = "Samtaler";
  $("conversation-list").classList.remove("search-results");
  $("list-empty").textContent = "Ingen samtaler endnu.";
  const list = $("conversation-list");
  list.replaceChildren(
    ...conversations.map((c) => {
      const li = document.createElement("li");
      li.className = c.id === currentId ? "conversation-item active" : "conversation-item";

      const open = document.createElement("button");
      open.type = "button";
      open.className = "conversation-open";
      if (c.id === currentId) open.setAttribute("aria-current", "page");
      const strong = document.createElement("strong");
      strong.textContent = c.title;
      const small = document.createElement("small");
      small.textContent = relativeDate(c.updatedAt);
      // Sidebaren viser kun titlen; datoen står i tooltippet.
      open.title = `${c.title} · ${small.textContent}`;
      open.append(strong, small);
      open.addEventListener("click", () => openConversation(c.id));

      const del = document.createElement("button");
      del.type = "button";
      del.className = "icon-button conversation-delete";
      del.setAttribute("aria-label", `Slet "${c.title}"`);
      del.title = "Slet samtale";
      del.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/></svg>';
      del.addEventListener("click", () => removeConversation(c));

      li.append(open, del);
      return li;
    }),
  );
  $("list-empty").hidden = conversations.length > 0;
}

async function loadConversations() {
  try {
    const res = await fetch("/api/conversations");
    if (!res.ok) throw new Error();
    conversations = (await res.json()).conversations;
  } catch {
    toast("Kunne ikke hente dine samtaler.", "error");
  }
  renderConversationList();
}

function setTitle(title) {
  const el = $("title");
  el.textContent = title || "Ny samtale";
  el.classList.toggle("editable", Boolean(currentId));
  if (platformNav.current() === "chat") document.title = `${currentId ? title : "Chat"} · ${brandTitle}`;
}

// Hashen (#chat, #reports, …) er det aktive modul og bevares.
function setUrl() {
  const url = new URL(window.location.href);
  url.search = currentId ? `?c=${currentId}` : "";
  history.replaceState(null, "", url.pathname + url.search + url.hash);
}

// Serveren har gemt samtalen: nyt id ved første svar, ny titel og placering øverst i listen.
function onConversationSaved(saved) {
  const isNew = currentId !== saved.id;
  currentId = saved.id;
  conversations = [{ id: saved.id, title: saved.title, updatedAt: saved.updatedAt }, ...conversations.filter((c) => c.id !== saved.id)];
  renderConversationList();
  setTitle(saved.title);
  if (isNew) setUrl();
}

function onTitle({ id, title }) {
  if (!id || !title) return;
  conversations = conversations.map((c) => (c.id === id ? { ...c, title } : c));
  renderConversationList();
  if (id === currentId) setTitle(title);
}

function blockedWhileBusy() {
  if (!busy) return false;
  toast("Vent til svaret er færdigt – eller svar på bekræftelsen.", "error");
  return true;
}

function resetChat() {
  artifacts.reset();
  messagesEl.replaceChildren();
  conversation = [];
  clearAttachment();
  $("jump").hidden = true;
  updateWelcome();
}

function newConversation() {
  if (blockedWhileBusy()) return;
  platformNav.go("chat");
  currentId = null;
  resetChat();
  setTitle("Ny samtale");
  setUrl();
  renderConversationList();
  closeSidebarOnMobile();
  input.focus();
}

// navigate: false ved sideindlæsning, så et andet modul i URL'en (fx #reports) bliver stående.
async function openConversation(id, { navigate = true } = {}) {
  if (blockedWhileBusy()) return;
  // Samtalerne ligger i den fælles sidebar, så et klik fra et andet modul går til chatten.
  if (navigate) platformNav.go("chat");
  if (id === currentId && messagesEl.children.length) {
    closeSidebarOnMobile();
    return;
  }
  let data;
  try {
    const res = await fetch(`/api/conversations/${encodeURIComponent(id)}`);
    if (res.status === 401) return void (window.location.href = "/login");
    if (!res.ok) throw new Error(res.status === 404 ? "Samtalen findes ikke længere." : "Kunne ikke åbne samtalen.");
    data = await res.json();
  } catch (err) {
    toast(err.message || "Kunne ikke åbne samtalen.", "error");
    if (id === currentId || !currentId) newConversation();
    return;
  }
  currentId = data.id;
  resetChat();
  artifacts.load(data.id);
  conversation = data.messages;
  data.messages.forEach((m, i) => {
    const el = addMessage(m.role, m.content, m.role === "user" ? i : undefined);
    if (m.role === "assistant") addMeta(el, m);
  });
  setTitle(data.title);
  setUrl();
  renderConversationList();
  closeSidebarOnMobile();
  requestAnimationFrame(() => scrollToBottom(false));
}

// Andre moduler (fx Dokumenter) stiller et spørgsmål i en ny samtale; newConversation skifter til chatten.
function askInChat(text) {
  if (blockedWhileBusy()) return;
  newConversation();
  send(text);
}

// Som askInChat, men beskeden står klar i feltet, så brugeren kan rette den og selv sende (fx fra Handlinger).
function draftInChat(text) {
  if (blockedWhileBusy()) return;
  newConversation();
  setDraft(text);
}

function setDraft(text) {
  input.value = text;
  autoresize();
  input.focus();
  input.setSelectionRange(text.length, text.length);
}

// Præsentationer-modulet åbner et artefakt i split-view: i dets samtale, så man kan bede om ændringer, ellers i en ny.
// Et artefakt med content (eksempler uden for databasen) vises direkte; ellers hentes det. draft forudfylder beskedfeltet.
async function openArtifactInChat(artifact, { draft } = {}) {
  if (blockedWhileBusy()) return;
  if (artifact.conversationId) await openConversation(artifact.conversationId);
  else newConversation();
  if (artifact.content) artifacts.add(artifact);
  else artifacts.open(artifact.id);
  if (draft) setDraft(draft);
}

async function removeConversation(c) {
  if (c.id === currentId && blockedWhileBusy()) return;
  if (!confirm(`Slet samtalen "${c.title}"? Det kan ikke fortrydes.`)) return;
  try {
    const res = await fetch(`/api/conversations/${encodeURIComponent(c.id)}`, { method: "DELETE" });
    if (!res.ok && res.status !== 404) throw new Error();
  } catch {
    toast("Kunne ikke slette samtalen.", "error");
    return;
  }
  conversations = conversations.filter((x) => x.id !== c.id);
  if (c.id === currentId) newConversation();
  else renderConversationList();
}

// Titel kan omdøbes ved klik (kun gemte samtaler).
$("title").addEventListener("click", () => {
  if (!currentId) return;
  const button = $("title");
  const field = document.createElement("input");
  field.className = "title-input";
  field.value = button.textContent;
  field.maxLength = 200;
  field.setAttribute("aria-label", "Samtaletitel");
  button.hidden = true;
  button.after(field);
  field.focus();
  field.select();

  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    const title = field.value.trim();
    field.remove();
    button.hidden = false;
    if (!save || !title || title === button.textContent) return;
    const previous = button.textContent;
    setTitle(title);
    try {
      const res = await fetch(`/api/conversations/${encodeURIComponent(currentId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title }),
      });
      if (!res.ok) throw new Error();
      const saved = await res.json();
      conversations = conversations.map((c) => (c.id === saved.id ? { ...c, title: saved.title } : c));
      renderConversationList();
    } catch {
      setTitle(previous);
      toast("Kunne ikke omdøbe samtalen.", "error");
    }
  };
  field.addEventListener("keydown", (event) => {
    if (event.key === "Enter") { event.preventDefault(); finish(true); }
    if (event.key === "Escape") finish(false);
  });
  field.addEventListener("blur", () => finish(true));
});

// Sidebaren (åbn/luk, moduler) styres af navigation.js. Tilbage i chatten får fanen samtalens titel igen.
document.addEventListener("modulechange", (event) => {
  if (event.detail.module === "chat") document.title = `${currentId ? $("title").textContent : "Chat"} · ${brandTitle}`;
});

// ---------- Tema ----------

function renderThemeToggle() {
  const dark = document.documentElement.dataset.theme === "dark";
  // SVG-elementer har ingen .hidden-property, så attributten sættes direkte.
  document.querySelector(".icon-moon").toggleAttribute("hidden", dark);
  document.querySelector(".icon-sun").toggleAttribute("hidden", !dark);
  $("theme-toggle").setAttribute("aria-label", dark ? "Skift til lyst tema" : "Skift til mørkt tema");
}
$("theme-toggle").addEventListener("click", () => {
  setColorScheme(getColorScheme() === "dark" ? "light" : "dark");
  renderThemeToggle();
});
renderThemeToggle();

// ---------- Forbindelser ----------

const CONNECTION_KEYS = ["outlook", "slack", "google", "github", "economic", "dinero", "sql"];

// Den kompakte linje i sidebaren: de forbundne systemer med en prik foran (Websider er altid med og udelades).
function renderConnectionSummary(failed = false) {
  const connected = CONNECTION_KEYS.filter((key) => $(`${key}-dot`).classList.contains("on"));
  const items = connected.map((key) => {
    const item = document.createElement("span");
    item.className = "connection-chip";
    const dot = document.createElement("span");
    dot.className = "connection-dot on";
    dot.setAttribute("aria-hidden", "true");
    item.append(dot, $(`${key}-dot`).closest(".connection").querySelector("strong").textContent);
    return item;
  });
  if (!items.length) {
    const none = document.createElement("span");
    none.className = "connection-none";
    none.textContent = failed ? "Kunne ikke hente status" : "Ingen systemer forbundet";
    items.push(none);
  }
  $("connection-summary").replaceChildren(...items);
}

// connectors er null, hvis status ikke kunne hentes. enabled = personlige connectors orgen tillader.
function renderConnectors(connectors, enabled = []) {
  renderConnectorRows(connectors, enabled);
  renderConnectionSummary(!connectors);
}

function renderConnectorRows(connectors, enabled) {
  const set = (key, connected, text, canConnect) => {
    $(`${key}-dot`).classList.toggle("on", connected);
    $(`${key}-status`).textContent = text;
    const link = document.getElementById(`${key}-connect`);
    if (link) link.hidden = !canConnect;
  };
  if (!connectors) {
    for (const key of CONNECTION_KEYS) set(key, false, "Kunne ikke hente status", false);
    return;
  }
  const DISABLED = "Ikke aktiveret af din organisation";
  if (enabled.includes("outlook")) {
    set("outlook", connectors.outlook, connectors.outlook ? "Microsoft 365" : "Ikke forbundet", !connectors.outlook);
  } else {
    set("outlook", false, DISABLED, false);
  }
  const slack = connectors.slack || {};
  if (enabled.includes("slack")) {
    set("slack", Boolean(slack.connected), slack.connected ? slack.teamName || "Forbundet" : "Ikke forbundet", !slack.connected);
  } else {
    set("slack", false, DISABLED, false);
  }
  const google = connectors.google || {};
  if (enabled.includes("google")) {
    set("google", Boolean(google.connected), google.connected ? "Google Workspace" : "Ikke forbundet", !google.connected);
  } else {
    set("google", false, DISABLED, false);
  }
  const github = connectors.github || {};
  if (enabled.includes("github")) {
    set("github", Boolean(github.connected), github.connected ? github.username || "Forbundet" : "Ikke forbundet", !github.connected);
  } else {
    set("github", false, DISABLED, false);
  }
  const economic = connectors.economic || {};
  if (enabled.includes("economic")) {
    set("economic", Boolean(economic.connected), economic.connected ? economic.companyName || "Forbundet" : "Ikke forbundet", !economic.connected);
  } else {
    set("economic", false, DISABLED, false);
  }
  const dinero = connectors.dinero || {};
  if (enabled.includes("dinero")) {
    set("dinero", Boolean(dinero.connected), dinero.connected ? dinero.organizationName || "Forbundet" : "Ikke forbundet", !dinero.connected);
  } else {
    set("dinero", false, DISABLED, false);
  }
  const sql = connectors.sql || {};
  const sqlText = sql.shared ? `${sql.sharedName || "SQL Server"} · Delt af din organisation` : sql.personal ? "Personlig forbindelse" : "Sættes op af administrator";
  set("sql", Boolean(sql.personal || sql.shared), sqlText, false);
}

function firstName(data) {
  const name = data.displayName?.trim().split(/\s+/)[0];
  if (name) return name;
  const local = (data.email || "").split("@")[0].split(/[._-]/)[0];
  return local ? local[0].toUpperCase() + local.slice(1) : "";
}

function applyTheme(theme = {}) {
  // Platformens farver er neutrale (layout.css); orgen styrer kun primærfarven (accent-bjælke og send-knap).
  if (theme.primaryColor) {
    document.documentElement.style.setProperty("--primary", theme.primaryColor);
    document.documentElement.style.setProperty("--org-primary", theme.primaryColor);
  }
  // Præsentationernes accentfarve (titelslide og grafer, se chat.css og artifacts.js).
  if (theme.accentColor) document.documentElement.style.setProperty("--org-accent", theme.accentColor);

  brandTitle = theme.companyName?.trim() || "G&A";
  $("brand-name").textContent = brandTitle;
  // De andre moduler sætter selv fanetitlen.
  if (platformNav.current() === "chat") document.title = `${currentId ? $("title").textContent : "Chat"} · ${brandTitle}`;

  // Lille mærke i sidebaren: logoet, ellers forbogstavet i navnet.
  const mark = $("brand-mark");
  const logoUrl = theme.logoUrl?.trim();
  if (logoUrl) {
    if (mark.querySelector("img")?.getAttribute("src") !== logoUrl) mark.replaceChildren(Object.assign(document.createElement("img"), { src: logoUrl, alt: "" }));
  } else {
    mark.textContent = brandTitle.charAt(0).toUpperCase();
  }
  mark.classList.toggle("has-logo", Boolean(logoUrl));
  applyOrgFavicon(theme);
  // Orgens logo er det første man ser i en ny samtale: stort og centreret over velkomsten.
  const welcomeLogo = $("welcome-logo");
  if (logoUrl) {
    welcomeLogo.src = logoUrl;
    welcomeLogo.alt = brandTitle;
  } else {
    welcomeLogo.removeAttribute("src");
  }
  welcomeLogo.hidden = !logoUrl;

  if (theme.welcomeMessage?.trim()) $("welcome-message").textContent = theme.welcomeMessage.trim();
  if (theme.chatPlaceholder?.trim()) input.placeholder = theme.chatPlaceholder.trim();
}

applyTheme(window.__ORG_THEME__ || {});

fetch("/api/me")
  .then((res) => {
    if (res.status === 401) {
      window.location.href = "/login";
      return null;
    }
    return res.json();
  })
  .then((data) => {
    if (!data) return;
    me = data;
    applyTheme(data.theme || {});
    initUserMenu(data);
    const isAdmin = ["platform_admin", "org_admin"].includes(data.role);
    $("admin-link").hidden = !isAdmin;
    $("admin-link").href = data.role === "platform_admin" ? "/settings#all-orgs" : "/settings#users";
    $("admin-label").textContent = data.role === "org_admin" ? "Brugere" : "Admin";

    const name = firstName(data);
    $("welcome-title").textContent = name ? `Hej, ${name}` : "Hej";

    const enabled = data.enabledPersonalConnectors || [];
    renderConnectors(data.connectors, enabled);
    const c = data.connectors;
    // Kun når brugeren intet har forbundet, og organisationen heller intet har sat op. Har orgen systemer slået til,
    // viser startskærmen forslag til dem i stedet, og "+ Forbind flere systemer" ligger i Forbindelser.
    const nothingConnected = c && !c.outlook && !c.slack?.connected && !c.google?.connected && !c.github?.connected && !c.economic?.connected && !c.dinero?.connected && !c.sql?.personal && !c.sql?.shared;
    if (nothingConnected && enabled.length === 0) {
      $("welcome-hint").textContent = "Din organisation har endnu ikke slået nogen forbindelser til – men du kan altid bede mig læse en webside.";
      $("welcome-hint").hidden = false;
    }
  })
  .catch(() => renderConnectors(null));

// Luk forbindelses-menuen ved klik udenfor.
const connectionsEl = $("connections");
document.addEventListener("click", (event) => {
  if (connectionsEl.open && !connectionsEl.contains(event.target)) connectionsEl.open = false;
});

// ---------- Events ----------

form.addEventListener("submit", (event) => {
  event.preventDefault();
  send();
});

input.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    send();
  }
});
input.addEventListener("input", autoresize);

$("attach").addEventListener("click", () => $("file-input").click());
$("file-input").addEventListener("change", (event) => {
  const [file] = event.target.files;
  event.target.value = ""; // samme fil kan vælges igen
  if (file) uploadFile(file);
});

$("chips").addEventListener("click", (event) => {
  const chip = event.target.closest(".chip");
  if (chip?.dataset.send) send(chip.dataset.send);
});

// Forslag ud fra brugerens systemer (eller dem organisationen har sat op); ingen generiske standardforslag.
async function loadSuggestions() {
  try {
    const res = await fetch("/api/suggestions");
    if (!res.ok) return;
    const { questions } = await res.json();
    if (!Array.isArray(questions) || !questions.length) return;
    const chips = questions.map((q) => {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "chip";
      chip.dataset.send = q.text;
      chip.append(connectorIcon(q.connector, 16), q.text);
      return chip;
    });
    $("chips").replaceChildren(...chips);
  } catch {}
}

$("new-chat").addEventListener("click", newConversation);

document.addEventListener("keydown", (event) => {
  const mod = event.metaKey || event.ctrlKey;
  // Ctrl/⌘+N er reserveret af de fleste browsere (nyt vindue); Ctrl/⌘+Shift+O virker overalt.
  if (mod && ((event.key.toLowerCase() === "n" && !event.shiftKey) || (event.key.toLowerCase() === "o" && event.shiftKey))) {
    event.preventDefault();
    newConversation();
  }
  // Dialogen lukker selv på Escape; resten af siden skal ikke reagere.
  if (event.key === "Escape" && !economicDialog.open) {
    if (connectionsEl.open) {
      connectionsEl.open = false;
      connectionsEl.querySelector("summary").focus();
    } else if (search) {
      closeSearch();
    } else if (app.classList.contains("open")) {
      setSidebarOpen(false);
    }
  }
});

// ---------- Start ----------

// Tilbage fra en connector-OAuth (eller en afvist admin-side): vis resultatet én gang.
// ---------- e-conomic: tokens indtastes her, da e-conomic ikke bruger OAuth ----------

async function refreshConnectors() {
  try {
    const res = await fetch("/api/me", { cache: "no-store" });
    if (!res.ok) return;
    const data = await res.json();
    me = data;
    renderConnectors(data.connectors, data.enabledPersonalConnectors || []);
  } catch {}
}

const economicDialog = $("economic-dialog");
const economicForm = $("economic-form");
const economicError = $("economic-error");

$("economic-connect").addEventListener("click", () => {
  connectionsEl.open = false;
  economicForm.reset();
  economicError.hidden = true;
  economicDialog.showModal();
});
$("economic-cancel").addEventListener("click", () => economicDialog.close());

economicForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const appSecretToken = economicForm.elements.appSecretToken.value.trim();
  const agreementGrantToken = economicForm.elements.agreementGrantToken.value.trim();
  if (!appSecretToken || !agreementGrantToken) {
    economicError.textContent = "Udfyld begge tokens.";
    economicError.hidden = false;
    return;
  }
  const save = $("economic-save");
  save.disabled = true;
  save.textContent = "Tester forbindelsen…";
  economicError.hidden = true;
  try {
    const res = await fetch("/api/economic-connection", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ appSecretToken, agreementGrantToken }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) throw new Error(data.error || "Kunne ikke forbinde til e-conomic.");
    economicDialog.close();
    $("welcome-hint").hidden = true;
    toast(`${data.message || "e-conomic er forbundet"}. Du kan nu spørge til kunder, fakturaer og varer.`);
    refreshConnectors();
  } catch (err) {
    economicError.textContent = err.message;
    economicError.hidden = false;
  } finally {
    save.disabled = false;
    save.textContent = "Gem tokens";
  }
});

const RESULT_MESSAGES = {
  outlook: {
    connected: ["success", "Microsoft 365 er forbundet. Du kan nu spørge til mail, kalender, filer, kontakter og opgaver."],
    cancelled: ["error", "Forbindelsen til Outlook blev annulleret."],
    error: ["error", "Outlook-forbindelsen fejlede. Prøv igen via Forbindelser."],
  },
  slack: {
    connected: ["success", "Slack er forbundet. Du kan nu spørge til dine kanaler og beskeder."],
    cancelled: ["error", "Forbindelsen til Slack blev annulleret."],
    error: ["error", "Slack-forbindelsen fejlede. Prøv igen via Forbindelser."],
  },
  google: {
    connected: ["success", "Google er forbundet. Du kan nu spørge til Gmail, kalender, Drive, kontakter og opgaver."],
    partial: ["error", "Google er forbundet, men ikke alle tilladelser blev givet. Forbind igen og sæt flueben ved alle for at bruge alle funktioner."],
    cancelled: ["error", "Forbindelsen til Google blev annulleret."],
    error: ["error", "Google-forbindelsen fejlede. Prøv igen via Forbindelser."],
  },
  github: {
    connected: ["success", "GitHub er forbundet. Du kan nu spørge til dine repos, issues og pull requests."],
    cancelled: ["error", "Forbindelsen til GitHub blev annulleret."],
    error: ["error", "GitHub-forbindelsen fejlede. Prøv igen via Forbindelser."],
  },
  economic: {
    connected: ["success", "e-conomic er forbundet. Du kan nu spørge til kunder, fakturaer og varer."],
    cancelled: ["error", "Forbindelsen til e-conomic blev annulleret."],
    expired: ["error", "e-conomic-forbindelsen skal startes fra Forbindelser. Prøv igen derfra."],
    error: ["error", "e-conomic-forbindelsen fejlede. Prøv igen via Forbindelser."],
  },
  dinero: {
    connected: ["success", "Dinero er forbundet. Du kan nu spørge til fakturaer, kontakter, produkter og saldobalance."],
  },
  error: { admin: ["error", "Admin-siden kræver administrator-adgang."] },
};
const params = new URLSearchParams(window.location.search);
for (const [param, messages] of Object.entries(RESULT_MESSAGES)) {
  const result = messages[params.get(param)];
  if (result) toast(result[1], result[0]);
}

updateWelcome();
loadSuggestions();
loadConversations();
const startId = params.get("c");
if (startId && /^[0-9a-f-]{36}$/i.test(startId)) openConversation(startId, { navigate: false });
else setUrl();
// Et forslag valgt i velkomstguiden (/chat?q=…) stilles med det samme i en ny samtale.
const startQuestion = params.get("q")?.trim().slice(0, 500);
if (startQuestion && !startId) send(startQuestion);

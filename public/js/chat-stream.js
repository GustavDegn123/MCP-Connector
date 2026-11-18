// Ét svar fra assistenten: SSE-streaming fra /api/chat, statuslinjer under tool-kald og afslutning eller fejl.

import { showConfirmation } from "./chat-confirm.js";
import { onConversationSaved, onTitle } from "./chat-history.js";
import { addActions, addError, addMessage, addMeta, addTime, noteNewContent, rawMarkdown, reducedMotion, renderMarkdown, scrollToBottom, toast, updateWelcome } from "./chat-core.js";
import { messagesEl, state } from "./chat-state.js";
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
  read_webpage: "Læser webside…",
  search_webpage_links: "Finder links…",
  customer_summary: "Henter kundeprofil…",
  list_projects: "Henter projekter…",
  get_project: "Henter projekt…",
  create_project: "Opretter projekt…",
  update_project: "Opdaterer projekt…",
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
  confirm_import: "Importerer projekter…",
  generate_quote_pdf: "Laver tilbuds-PDF…",
  update_quote_status: "Ændrer tilbudsstatus…",
  update_quote_item: "Opdaterer linjepost…",
  delete_quote_item: "Sletter linjepost…",
  get_unbilled_work: "Finder ufaktureret arbejde…",
  link_invoice_to_project: "Kobler faktura til projekt…",
  auto_link_invoices: "Kobler fakturaer til projekter…",
  get_agent_overview: "Samler ventende opgaver…",
  list_inbox_leads: "Henter kundehenvendelser…",
  create_quote_from_lead: "Opretter projekt og tilbud fra henvendelsen…",
  send_quote_email: "Sender tilbuddet…",
  list_pending_followups: "Finder tilbud, der mangler opfølgning…",
  send_quote_followup: "Sender opfølgning…",
  mark_quote_lost: "Markerer tilbuddet som tabt…",
  search_everywhere: "Søger på tværs af dine systemer…",
  generate_presentation: "Laver præsentation…",
  create_ordrestyring_case: "Opretter sag i Ordrestyring…",
  create_ordrestyring_debtor: "Opretter kunde i Ordrestyring…",
  update_ordrestyring_case_status: "Skifter sagsstatus i Ordrestyring…",
  add_ordrestyring_case_document: "Tilknytter dokument i Ordrestyring…",
};

export const DOTS = '<span class="dots" aria-hidden="true"><span></span><span></span><span></span></span>';
// Tænke-indikatoren i svarets status, indtil første tekst kommer (og under tool-kald).
const TYPING_DOTS = '<span class="typing-dots" aria-hidden="true"><span></span><span></span><span></span></span>';
// Roterende statustekster, mens AI'en tænker uden at køre et tool.
const THINKING_LABELS = ["Tænker...", "Analyserer dit spørgsmål...", "Forbereder svar..."];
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
// Ny tekst toner frem (.chunk-appear i chat.css); skal matche animationens varighed.
const CHUNK_FADE_MS = 300;
// Blokke, der som helhed kan tone frem (glider også op); tekst midt i en eksisterende blok toner kun frem.
const FADE_BLOCKS = /^(P|LI|H3|H4|PRE|BLOCKQUOTE|TABLE|TR|HR)$/;

// Ét svar fra assistenten; kan fylde flere bobler, hvis en bekræftelse ligger midt i.
export function createTurn({ userIndex, userEl }) {
  const turn = { text: "", notes: [], needsBreak: false, activeTools: 0, userIndex, userEl };

  turn.newBubble = () => {
    const el = document.createElement("div");
    el.className = "message assistant message-bubble-appear";
    el.setAttribute("aria-busy", "true");
    const content = document.createElement("div");
    content.className = "content md";
    const status = document.createElement("div");
    status.className = "status";
    el.append(content, status);
    messagesEl.appendChild(el);
    // text: modtaget; shown: hvor meget af den der er vist; painted: hvor meget der står i DOM'en.
    // rendered: længden af den renderede tekst (textContent); reveals: nyligt viste stykker, der stadig toner frem.
    turn.bubble = { el, content, status, text: "", shown: 0, painted: 0, lastPaint: 0, slow: false, closing: false, frame: 0, rotateTimer: 0, rendered: 0, reveals: [] };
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
    status.innerHTML = TYPING_DOTS;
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
    const html = renderMarkdown(text);
    bubble.content.innerHTML = html;
    bubble.el.classList.toggle("wide", /<(table|blockquote)/.test(html));
    fadeInNewText(bubble);
    bubble.slow = performance.now() - started > SLOW_RENDER_MS;
    bubble.lastPaint = performance.now();
    bubble.painted = bubble.shown;
  }

  // Ny tekst toner frem. Hele svaret renderes forfra hver frame, så en animation på et element ville starte forfra
  // hver gang. I stedet huskes, hvornår hvert stykke tekst (målt i renderet textContent) blev vist første gang; efter
  // hver render pakkes de stykker, der stadig er under CHUNK_FADE_MS gamle, ind igen med en negativ animation-delay
  // svarende til deres alder, så animationen fortsætter, hvor den var. Renderet tekst vokser som et prefix
  // (markdown-syntaks tæller ikke med), så positionerne holder fra frame til frame.
  function fadeInNewText(bubble) {
    const { content } = bubble;
    const length = content.textContent.length;
    const now = performance.now();
    if (reducedMotion.matches) {
      bubble.rendered = length;
      bubble.reveals = [];
      return;
    }
    // Kan skrumpe, fx når en halv tabel skjules igen; stykker efter den nye længde glemmes.
    if (length < bubble.rendered) bubble.reveals = bubble.reveals.filter((r) => r.from < length);
    if (length > bubble.rendered) bubble.reveals.push({ from: bubble.rendered, at: now });
    bubble.rendered = length;
    bubble.reveals = bubble.reveals.filter((r) => now - r.at < CHUNK_FADE_MS);
    if (bubble.reveals.length === 0) return;

    const reveals = bubble.reveals;
    const firstFrom = reveals[0].from;
    // Det nyeste stykke, der omfatter position offset (reveals er sorteret efter from).
    const revealAt = (offset) => {
      for (let i = reveals.length - 1; i >= 0; i--) if (reveals[i].from <= offset) return i;
      return -1;
    };
    const animate = (el, reveal) => {
      el.classList.add("chunk-appear");
      el.style.animationDelay = `${-Math.round(now - reveal.at)}ms`;
    };

    let offset = 0;
    // covered: indeks for det stykke, som en omsluttende blok allerede toner frem; dets tekst pakkes ikke ind igen.
    function visit(node, covered) {
      if (node.nodeType === Node.TEXT_NODE) {
        const start = offset;
        const end = start + node.length;
        offset = end;
        if (end <= firstFrom) return;
        // Del tekstnoden ved stykkernes grænser, bagfra, så de tidligere positioner i noden ikke flytter sig.
        let tail = node;
        const cuts = [];
        for (let i = revealAt(start); i < reveals.length; i++) {
          const from = Math.max(start, i < 0 ? start : reveals[i].from);
          const to = Math.min(end, i + 1 < reveals.length ? reveals[i + 1].from : end);
          if (from < to && i >= 0 && i !== covered) cuts.push({ i, from, to });
        }
        for (let k = cuts.length - 1; k >= 0; k--) {
          const { i, from, to } = cuts[k];
          if (to - start < tail.length) tail.splitText(to - start);
          const piece = from > start ? tail.splitText(from - start) : tail;
          const span = document.createElement("span");
          animate(span, reveals[i]);
          piece.replaceWith(span);
          span.append(piece);
        }
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const size = node.textContent.length;
      // Hele elementet er ældre end de stykker, der toner frem: spring det over uden at gå ned i det.
      if (offset + size <= firstFrom) {
        offset += size;
        return;
      }
      let inner = covered;
      if (FADE_BLOCKS.test(node.tagName) && offset >= firstFrom) {
        const i = revealAt(offset);
        if (i >= 0 && i !== covered) {
          animate(node, reveals[i]);
          inner = i;
        }
      }
      for (const child of [...node.childNodes]) visit(child, inner);
    }
    for (const child of [...content.childNodes]) visit(child, -1);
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

  // Den endelige render, når al tekst er vist: uden midlertidigt lukket formatering. De sidste stykker toner færdigt frem.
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
export async function streamInto(turn, url, body) {
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (err) {
    console.warn("Chat-request fejlede:", err);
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
        case "confirm_create_economic_draft":
        case "confirm_book_economic_invoice":
        case "confirm_create_dinero_invoice":
        case "confirm_create_dinero_contact":
        case "confirm_eregnskab_action":
        case "confirm_ordrestyring_action":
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
        case "confirm_create_quote_from_lead":
        case "confirm_send_quote_email":
        case "confirm_send_quote_followup":
        case "confirm_mark_quote_lost":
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
  } catch (err) {
    console.warn("Streamingen blev afbrudt:", err);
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
  } catch (err) { console.warn("Sene stream-events (titel) kunne ikke læses:", err); }
}

// Lokal kopi af historikken, hvis den gemte version ikke kan hentes.
function historyText(turn) {
  return [turn.text.trim(), ...turn.notes].filter(Boolean).join("\n\n");
}

// Serveren gemmer samtalen; den gemte version er sandheden for historikken der sendes næste gang.
async function syncConversation(fallback) {
  if (state.currentId) {
    try {
      const res = await fetch(`/api/conversations/${encodeURIComponent(state.currentId)}`);
      if (res.ok) {
        state.conversation = (await res.json()).messages;
        return;
      }
    } catch (err) { console.warn("Den gemte samtale kunne ikke hentes; lokal historik bruges:", err); }
  }
  fallback();
}

async function finishTurn(turn) {
  turn.closeBubble();
  if (!turn.text.trim()) addMessage("assistant", "(tomt svar)");
  // Kilder og handlinger fra hele turen (også før en bekræftelse) vises under det sidste svar.
  const last = turn.bubble.el.isConnected ? turn.bubble.el : [...messagesEl.querySelectorAll(".message.assistant")].at(-1);
  if (last) {
    addMeta(last, turn);
    addTime(last);
  }
  await syncConversation(() => state.conversation.push({ role: "assistant", content: historyText(turn) || "(tomt svar)" }));
}

function failTurn(turn, message, options) {
  if (turn.bubble.text.trim()) {
    // Det delvise svar er gemt på serveren og beholdes i historikken.
    addError(message, { ...options, parent: turn.bubble.el });
    turn.closeBubble();
    syncConversation(() => state.conversation.push({ role: "assistant", content: historyText(turn) }));
  } else if (historyText(turn)) {
    // Efter en bekræftelse: handlingen kan være udført, så brugerens besked må ikke fjernes.
    turn.closeBubble();
    syncConversation(() => state.conversation.push({ role: "assistant", content: historyText(turn) }));
    addError(message, options);
  } else {
    turn.closeBubble();
    // Beskeden fjernes fra historikken, så næste forsøg ikke sender den to gange.
    if (state.conversation.length === turn.userIndex + 1) state.conversation.pop();
    // Beskeden er ikke en del af samtalen længere og kan derfor ikke redigeres eller sendes igen herfra.
    if (turn.userEl) {
      delete turn.userEl.dataset.index;
      turn.userEl.querySelector(":scope > .message-actions")?.remove();
    }
    addError(message, options);
  }
  return "error";
}

// Fil-upload i beskedfeltet: vedhæftning, upload til /api/upload og filkort i samtalen.

import { updateWelcome } from "./chat-core.js";
import { $, input, messagesEl, state } from "./chat-state.js";
import { DOTS } from "./chat-stream.js";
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

export function renderAttachment() {
  const bar = $("attachment-bar");
  bar.replaceChildren();
  bar.hidden = !state.attachment;
  if (!state.attachment) return;

  const chip = document.createElement("div");
  chip.className = `attachment${state.attachment.status === "error" ? " error" : ""}`;
  const icon = document.createElement("span");
  icon.innerHTML = fileIcon(state.attachment.name);
  icon.setAttribute("aria-hidden", "true");
  const name = document.createElement("span");
  name.className = "attachment-name";
  name.textContent = state.attachment.name;
  name.title = state.attachment.name;
  const meta = document.createElement("span");
  meta.className = "attachment-meta";
  if (state.attachment.status === "uploading") meta.innerHTML = `Uploader ${DOTS}`;
  else if (state.attachment.status === "error") meta.textContent = state.attachment.error;
  else meta.textContent = describeFile(state.attachment.info);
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

export function clearAttachment() {
  state.attachment?.controller?.abort();
  state.attachment = null;
  renderAttachment();
}

export async function uploadFile(file) {
  clearAttachment();
  if (file.size > 10 * 1024 * 1024) {
    state.attachment = { status: "error", name: file.name, error: "Filen er for stor (max 10 MB)" };
    renderAttachment();
    return;
  }
  const current = { status: "uploading", name: file.name, controller: new AbortController() };
  state.attachment = current;
  renderAttachment();

  const body = new FormData();
  body.append("file", file);
  try {
    const res = await fetch("/api/upload", { method: "POST", body, signal: current.controller.signal });
    const data = await res.json().catch(() => ({}));
    if (state.attachment !== current) return;
    if (!res.ok) throw new Error(data.error || `Upload fejlede (${res.status})`);
    Object.assign(current, { status: "ready", info: data, controller: null });
  } catch (err) {
    console.warn("Upload fejlede:", err);
    if (state.attachment !== current || err.name === "AbortError") return;
    Object.assign(current, { status: "error", error: err.message || "Upload fejlede", controller: null });
  }
  renderAttachment();
}

export function addFileCard(file) {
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

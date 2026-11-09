// Chattens delte tilstand og faste DOM-elementer. Et blad-modul uden egne imports, så det altid er evalueret,
// før de øvrige chat-moduler (chat-core, chat-stream, chat-confirm, chat-history, chat-upload) bruger det.

export const state = {
  // Tekst-historik, der sendes til /api/chat.
  conversation: [],
  currentId: null,
  conversations: [],
  me: null,
  busy: false,
  brandTitle: window.__ORG_THEME__?.companyName?.trim() || APP_NAME,
  // Vedhæftet fil til næste besked: { status: "uploading" | "ready" | "error", name, info, error, controller }
  attachment: null,
};

export const $ = (id) => document.getElementById(id);
export const app = $("app");
export const messagesEl = $("messages");
export const scroller = $("scroller");
export const form = $("form");
export const input = $("input");
export const sendButton = $("send");
export const mobileQuery = window.matchMedia("(max-width: 767px)");

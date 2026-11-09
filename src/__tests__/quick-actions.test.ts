import { describe, expect, it } from "vitest";
import { quickActionsFor } from "../tools/quick-actions.js";

// Fra chatten til projektet: tools, der opretter eller arbejder på en sag, giver en "Åbn projekt"-handling.

const PROJECT = "11111111-2222-3333-4444-555555555555";
const QUOTE = "66666666-7777-8888-9999-000000000000";
const open = { label: "Åbn projekt", type: "open_project", payload: { projectId: PROJECT } };

describe("Åbn projekt", () => {
  it("følger med, når en sag oprettes fra en henvendelse, sammen med Send tilbud, hvis der er en pris", () => {
    expect(quickActionsFor("create_quote_from_lead", {}, JSON.stringify({ projectId: PROJECT, quoteId: QUOTE, amountExclVat: 0 }))).toEqual([open]);
    expect(quickActionsFor("create_quote_from_lead", {}, JSON.stringify({ projectId: PROJECT, quoteId: QUOTE, amountExclVat: 5000 }))).toEqual([
      { label: "Send tilbud", type: "tool_call", payload: { tool: "send_quote_email", input: { quote_id: QUOTE } } },
      open,
    ]);
  });

  it("følger med sager og tilbud, der oprettes eller vises", () => {
    expect(quickActionsFor("create_project", {}, JSON.stringify({ created: true, project: { id: PROJECT } }))).toEqual([open]);
    expect(quickActionsFor("create_quote", {}, JSON.stringify({ created: true, quote: { id: QUOTE, projectId: PROJECT } }))).toEqual([open]);
    expect(quickActionsFor("get_project", {}, JSON.stringify({ id: PROJECT, title: "Tag" }))).toEqual([open]);
  });

  it("kræver et gyldigt id og et JSON-svar", () => {
    expect(quickActionsFor("create_project", {}, JSON.stringify({ project: { id: "javascript:alert(1)" } }))).toEqual([]);
    expect(quickActionsFor("create_project", {}, "Sagen kunne ikke oprettes.")).toEqual([]);
  });
});

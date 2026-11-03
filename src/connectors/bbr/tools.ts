import * as z from "zod/v4";
import { type ConnectorTool, defineOpenTool } from "../../tools/types.js";
import { lookupBbr } from "./api.js";

// BBR (Bygnings- og Boligregistret): offentlige bygningsdata for en adresse. Kræver ingen forbindelse hos brugeren;
// serveren bruger sine egne nøgler (se api.ts).

export const lookupBbrSchema = z.object({
  address: z.string().trim().min(3).max(300).describe("Fuld adresse med husnummer og gerne postnummer, fx 'Vesterbrogade 42, 1620 København V'"),
});

export const bbrTools: ConnectorTool[] = [
  defineOpenTool({
    name: "lookup_bbr",
    auditAction: "bbr.lookup",
    description:
      "Slår en adresse op i BBR og giver bygningens opførelsesår, tagmateriale, ydervægge, bebygget og samlet boligareal, antal etager, anvendelse og opvarmning. " +
      "Nyttigt før et tilbud (fx asbest i eternittag fra før 1990, antal etager til stillads). found: false betyder, at der ingen data er; fortsæt så uden.",
    schema: lookupBbrSchema,
    annotations: { readOnlyHint: true, openWorldHint: true },
    run: async (_userId, { address }) => JSON.stringify(await lookupBbr(address), null, 2),
  }),
];

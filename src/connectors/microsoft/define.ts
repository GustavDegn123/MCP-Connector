import { GraphError } from "@microsoft/microsoft-graph-client";
import * as z from "zod/v4";
import type { ConnectorTool, ToolSpec } from "../../tools/types.js";
import { OutlookNotConnectedError } from "./auth.js";
import { SERVER_URL } from "../../lib/env.js";
import { personalConnectorBlocked } from "../../db/users.js";

export const workAccountRequired = (product: string) =>
  `${product} kræver en Microsoft-arbejds- eller skolekonto. Denne server er sat op til personlige Microsoft-konti (AZURE_TENANT_ID=consumers).`;

export function defineTool<S extends z.ZodObject>(tool: ToolSpec<S, string>): ConnectorTool {
  return {
    ...tool,
    run: async (ctx, input) => {
      const args = tool.schema.parse(input);
      // Også allerede forbundne brugere stoppes, når org admin slår Outlook fra.
      const blocked = await personalConnectorBlocked(ctx.userId, "outlook");
      if (blocked) return blocked;
      let accessToken: string;
      try {
        accessToken = await ctx.accessToken();
      } catch (err) {
        if (err instanceof OutlookNotConnectedError) return err.message;
        throw err;
      }
      try {
        return await tool.run(accessToken, args);
      } catch (err) {
        // 403 skyldes typisk manglende samtykke hos brugere, der forbandt før OneDrive, To Do osv. kom til.
        if (err instanceof GraphError && err.statusCode === 403) {
          return `Microsoft afviste adgangen (${err.message}). Hvis du forbandt Microsoft 365, før denne funktion kom til, ` +
            `skal du forbinde igen via ${SERVER_URL}/auth/microsoft/connect for at give de nye tilladelser.`;
        }
        throw err;
      }
    },
  };
}

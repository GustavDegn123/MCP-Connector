import * as z from "zod/v4";
import type { ConnectorTool, ToolSpec } from "../../tools/types.js";
import { type GoogleAuth, withGoogleClient } from "./auth.js";
import { personalConnectorBlocked } from "../../db/users.js";

// Google Workspace er en personlig connector: kræver at orgen har slået den til og at brugeren har forbundet Google.
export function defineGoogleTool<S extends z.ZodObject>(tool: ToolSpec<S, GoogleAuth>): ConnectorTool {
  return {
    ...tool,
    run: async (ctx, input) => {
      const args = tool.schema.parse(input);
      const blocked = await personalConnectorBlocked(ctx.userId, "google");
      if (blocked) throw new Error(blocked);
      return withGoogleClient(ctx.userId, (auth) => tool.run(auth, args));
    },
  };
}


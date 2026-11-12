import type * as z from "zod/v4";
import type { ConnectorTool, ToolSpec } from "../../tools/types.js";
import type { GoogleAuth } from "./auth.js";
import { defineConnectorTool } from "../../services/index.js";

// Google Workspace er en personlig connector: kræver at orgen har slået den til og at brugeren har forbundet Google.
export function defineGoogleTool<S extends z.ZodObject>(tool: ToolSpec<S, GoogleAuth>): ConnectorTool {
  return defineConnectorTool("google", tool);
}

import type * as z from "zod/v4";
import type { ConnectorTool, ToolSpec } from "../../tools/types.js";
import { defineConnectorTool } from "../../services/index.js";

export const workAccountRequired = (product: string) =>
  `${product} kræver en Microsoft-arbejds- eller skolekonto. Denne server er sat op til personlige Microsoft-konti (AZURE_TENANT_ID=consumers).`;

// Outlook er en personlig connector: org-tjek, Graph-token og oversættelse af 403 (manglende samtykke) sker i service layer'et.
export function defineTool<S extends z.ZodObject>(tool: ToolSpec<S, string>): ConnectorTool {
  return defineConnectorTool("outlook", tool);
}

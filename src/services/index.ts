// Service layer: den ene vej til brugernes forbindelser, org-tjek, audit-log, rate limits, validering og Claude-klienten.
// Bruges af MCP-tools (tools/registry.ts), web-chatten (api/chat-tools.ts) og agenterne (jobs/, connectors/inbox/agent-actions.ts).
export { aiForTask, OrgKeyRequiredError, type TaskAi } from "./ai.js";
export { AI_TASKS, type AiTask, costUsd, MODEL_PRICES, MODELS, modelFor } from "./model-config.js";
export { type AiUsageParams, logAiUsage } from "./usage-tracking.js";
export { actionLabel, recordAudit } from "./audit.js";
export {
  assertConnectorAllowed,
  ConnectorBlockedError,
  connectorBlocked,
  type ConnectorCredentials,
  createServiceContext,
  isConnected,
  orgDineroClient,
  orgEconomicClient,
  type ServiceContext,
  withConnection,
} from "./connections.js";
export { rateLimitKey, waitForRateLimitSlot } from "./rate-limit.js";
export { defineConnectorTool, defineOpenTool, defineUserTool, runTool } from "./tools.js";
export { assertTokenBudget, checkTokenBudget, PLAN_TOKEN_LIMITS, TOKEN_BUDGET_MESSAGE, type TokenBudget, TokenBudgetExceededError } from "./token-budget.js";

import { executionManager } from "../execution-manager.js";
import type { ExecutionInfo } from "../execution-manager.js";
import { claudeAccounts } from "./accounts.js";

// Falha de autenticação da conta (subscription expirada/revogada, tipicamente HTTP 401 quando o
// refresh_token também falha). Fica registrada na conta usada até um sucesso ou um novo login.
const AUTH_ERROR_PATTERN = /\b401\b|unauthorized|authentication_error|invalid[_ ]grant|oauth\b|token (has )?expired|run \/login|please log ?in|not logged in|credentials?.*(expired|invalid)/i;

export function looksLikeAuthError(message: string): boolean {
  return Boolean(message) && AUTH_ERROR_PATTERN.test(message);
}

export function initClaudeAccountWatch(): void {
  executionManager.on("error", (_id: string, info: ExecutionInfo, message: string) => {
    if (!info.claudeAccountId) return;
    if (looksLikeAuthError(String(message ?? ""))) claudeAccounts.recordAuthFailure(info.claudeAccountId, String(message));
    void claudeAccounts.refreshUsage(info.claudeAccountId);
  });
  executionManager.on("complete", (_id: string, info: ExecutionInfo) => {
    if (!info.claudeAccountId) return;
    claudeAccounts.clearAuthFailure(info.claudeAccountId);
    void claudeAccounts.refreshUsage(info.claudeAccountId);
  });
  claudeAccounts.startUsagePolling();
}

import type { CanUseTool, HookCallbackMatcher, Options } from "@anthropic-ai/claude-agent-sdk";
import { applyProfile } from "../providers/llm.js";
import { DEFAULT_PROJECT_MODEL, normalizeModel } from "../models-discovery.js";
import { buildSystemAppend } from "../runtime/system-append.js";
import { sharedHostInstruction } from "../runtime/shared-host.js";
import { collectSessionMcpServers } from "../runtime/mcp-servers.js";
import { resolveInitialPermissionMode } from "../runtime/permission-mode.js";
import { prependObscuraToPath } from "../obscura/session.js";
import { requesterOf } from "../requester.js";
import { useClaudeAccountEnv } from "./config-dir.js";
import type { AgentSessionInit, Effort } from "../runtime/types.js";

export type SdkEffortLevel = "low" | "medium" | "high" | "xhigh" | "max";
export type SdkFlagEffortLevel = SdkEffortLevel;

const EFFORT_SDK: Record<Effort, SdkEffortLevel> = {
  minimal: "low",
  low: "low",
  medium: "medium",
  high: "high",
  extra: "xhigh",
  max: "max",
  ultracode: "xhigh",
};

export function effortToSdk(effort: Effort): SdkEffortLevel {
  return EFFORT_SDK[effort];
}

export function effortToFlagLevel(effort: Effort): SdkFlagEffortLevel {
  return EFFORT_SDK[effort];
}

export function isUltracode(effort: Effort | undefined): boolean {
  return effort === "ultracode";
}

// As contas do pool são do admin; uma conta dedicada pertence aos projetos/agentes a que foi atribuída
// e uma conta pessoal ao usuário dono, que é quem executa a sessão.
// Além dos conectores (mcp__claude_ai_*), estas tools nativas alcançam a mesma conta: rotinas na nuvem
// (que usam os conectores), projetos, artifacts e notificações.
const CLAUDE_ACCOUNT_TOOLS = ["RemoteTrigger", "Projects", "Artifact", "ClaudeDesign", "DesignSync", "PushNotification", "ReadNotifications"];
const CLAUDE_ACCOUNT_TOOL_PATTERN = `mcp__claude_ai_.*|${CLAUDE_ACCOUNT_TOOLS.join("|")}`;
const CLAUDE_ACCOUNT_TOOL_RE = new RegExp(`^(?:${CLAUDE_ACCOUNT_TOOL_PATTERN})$`);

export function usesClaudeAccount(toolName: string): boolean {
  return CLAUDE_ACCOUNT_TOOL_RE.test(toolName);
}

// Vale em qualquer modo de permissão, inclusive bypass, e não depende de o CLI respeitar o opt-out.
function denyClaudeAccountTools(): HookCallbackMatcher {
  return {
    matcher: CLAUDE_ACCOUNT_TOOL_PATTERN,
    onFailure: "block",
    hooks: [async (input) => {
      if (input.hook_event_name !== "PreToolUse" || !usesClaudeAccount(input.tool_name)) return {};
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: "Os conectores e recursos da conta claude.ai do pool são exclusivos do administrador.",
        },
      };
    }],
  };
}

export interface BuildOptionsParams extends AgentSessionInit {
  abortController: AbortController;
  canUseTool: CanUseTool;
}

export function buildOptions(params: BuildOptionsParams): Options {
  const env = applyProfile(process.env, params.profile);
  delete env.CLAUDECODE;
  if (params.claudeAccount) useClaudeAccountEnv(env, params.claudeAccount.configDir);
  prependObscuraToPath(env);
  env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS = "1";
  const ownsClaudeAccount = requesterOf(params.username, params.userId).role === "admin" || params.claudeAccount?.dedicated === true;
  if (!ownsClaudeAccount) env.ENABLE_CLAUDEAI_MCP_SERVERS = "false";

  const permissionMode = resolveInitialPermissionMode(params);
  const effort = params.effort ?? "high";

  const options: Options = {
    model: normalizeModel(params.model ?? DEFAULT_PROJECT_MODEL),
    cwd: params.cwd,
    env,
    abortController: params.abortController,
    canUseTool: params.canUseTool,
    permissionMode,
    settingSources: ["project"],
    includePartialMessages: true,
    enableFileCheckpointing: true,
    systemPrompt: { type: "preset", preset: "claude_code", append: `${buildSystemAppend(params)}\n\nQuando precisar de uma resposta do usuário, use AskUserQuestion durante a execução. A pergunta será exibida imediatamente e a chamada aguardará as respostas. Continue o trabalho dependente dessas respostas somente após recebê-las. Não deixe perguntas apenas no texto final e não presuma escolhas ou aprovações.` },
    effort: effortToSdk(effort),
    stderr: params.stderr,
    // Subagentes não recebem o append do system prompt da sessão principal.
    hooks: {
      SubagentStart: [{
        hooks: [async () => ({ hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext: sharedHostInstruction() } })],
      }],
    },
  };

  if (!ownsClaudeAccount) {
    options.settings = { disableClaudeAiConnectors: true };
    options.disallowedTools = [...CLAUDE_ACCOUNT_TOOLS];
    options.hooks = { ...options.hooks, PreToolUse: [denyClaudeAccountTools()] };
  }

  if (params.additionalDirectories && params.additionalDirectories.length > 0) {
    options.additionalDirectories = params.additionalDirectories;
  }

  if (permissionMode === "bypassPermissions") {
    options.allowDangerouslySkipPermissions = true;
  }

  if (params.agentName) {
    options.extraArgs = { agent: params.agentName };
  }

  if (params.resumeSessionId) {
    options.resume = params.resumeSessionId;
    if (params.forkSession) options.forkSession = true;
  }

  const mcpServers = collectSessionMcpServers(params);
  if (Object.keys(mcpServers).length > 0) {
    options.mcpServers = mcpServers;
  }

  if (params.skills && params.skills.length > 0) {
    options.skills = params.skills;
  }

  if (params.plugins && params.plugins.length > 0) {
    options.plugins = params.plugins.map((path) => ({ type: "local", path }));
  }

  if (params.subagents && Object.keys(params.subagents).length > 0) {
    options.agents = params.subagents;
    options.allowedTools = ["Agent"];
  }

  return options;
}

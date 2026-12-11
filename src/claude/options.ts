import type { CanUseTool, Options } from "@anthropic-ai/claude-agent-sdk";
import { applyProfile } from "../providers/llm.js";
import { DEFAULT_PROJECT_MODEL, normalizeModel } from "../models-discovery.js";
import { buildSystemAppend } from "../runtime/system-append.js";
import { sharedHostInstruction } from "../runtime/shared-host.js";
import { collectSessionMcpServers } from "../runtime/mcp-servers.js";
import { resolveInitialPermissionMode } from "../runtime/permission-mode.js";
import { prependObscuraToPath } from "../obscura/session.js";
import { requesterOf } from "../requester.js";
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

export interface BuildOptionsParams extends AgentSessionInit {
  abortController: AbortController;
  canUseTool: CanUseTool;
}

export function buildOptions(params: BuildOptionsParams): Options {
  const env = applyProfile(process.env, params.profile);
  delete env.CLAUDECODE;
  prependObscuraToPath(env);
  env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS = "1";
  // Os conectores do claude.ai pertencem à conta Claude logada no servidor (a do admin).
  if (requesterOf(params.username, params.userId).role !== "admin") env.ENABLE_CLAUDEAI_MCP_SERVERS = "false";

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

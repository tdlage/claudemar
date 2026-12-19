import type { LlmProfile } from "../providers/llm.js";
import type { EventEmitter } from "node:events";
import type { AgentDefinition, McpServerConfig, PermissionMode } from "@anthropic-ai/claude-agent-sdk";
import type { AgentResult } from "../providers/types.js";
import type { MemoryTarget } from "../memory/session-memory.js";

export const EFFORTS = ["minimal", "low", "medium", "high", "extra", "max", "ultracode"] as const;
export type Effort = (typeof EFFORTS)[number];

export type PermissionDecision = "allow" | "always" | "deny";

export interface MessageBlock {
  type: "text" | "image";
  text?: string;
  source?: { type: "base64"; media_type: string; data: string };
}

export interface PendingPermission {
  reqId: string;
  toolName: string;
  input: Record<string, unknown>;
}

export interface UsageInfo {
  costUsd: number;
  tokens: number;
  contextPct: number;
}

export type SubagentTaskStatus = "running" | "completed" | "failed" | "stopped" | "killed";

export interface TaskEvent {
  phase: "started" | "progress" | "updated" | "done";
  taskId: string;
  description?: string;
  subagentType?: string;
  taskType?: string;
  workflowName?: string;
  status?: SubagentTaskStatus;
  tokens?: number;
  toolUses?: number;
  durationMs?: number;
  lastToolName?: string;
  summary?: string;
  error?: string;
}

export interface AgentSessionInit {
  taskMode?: "commit-push";
  profile: LlmProfile;
  // Conta Claude escolhida para a sessão; configDir null usa o diretório padrão do CLI.
  // Conta fora do pool (dedicada ao alvo ou pessoal do usuário que executa) libera os conectores e
  // recursos do claude.ai para quem usa a sessão.
  claudeAccount?: { configDir: string | null; dedicated: boolean };
  cwd: string;
  target: MemoryTarget;
  username?: string;
  userId?: string;
  model?: string;
  agentName?: string;
  planMode?: boolean;
  permissionMode?: PermissionMode;
  bypassPermissions?: boolean;
  resumeSessionId?: string | null;
  forkSession?: boolean;
  effort?: Effort;
  systemAppend?: string;
  additionalDirectories?: string[];
  skipIsolationInstruction?: boolean;
  subagents?: Record<string, AgentDefinition>;
  schedulerMode?: boolean;
  extraMcpServers?: Record<string, McpServerConfig>;
  skills?: string[];
  plugins?: string[];
  stderr?: (data: string) => void;
  permissionTimeoutMs?: number;
  inactivityTimeoutMs?: number;
  pendingTasksGraceMs?: number;
}

// Contrato comum dos runtimes (Claude Agent SDK e Codex SDK). Eventos emitidos:
// chunk, thinking, toolUse, sessionId, usage, result, failure, stderr, mode, slashCommands,
// mcpStatus, compact, checkpoint, task, permission, question, questionResolved, rateLimit.
export interface AgentSession extends EventEmitter {
  readonly target: MemoryTarget;
  readonly planMode: boolean;
  readonly agentName?: string;
  readonly schedulerMode: boolean;
  sendUserMessage(blocksOrText: string | MessageBlock[], ingestText?: string): void;
  appendUserMessage(blocksOrText: string | MessageBlock[]): boolean;
  interrupt(): Promise<void>;
  setPermissionMode(mode: PermissionMode): Promise<void>;
  setModel(id?: string): Promise<void>;
  setEffort(effort: Effort): Promise<void>;
  rewind(uuid: string): Promise<void>;
  respondPermission(reqId: string, decision: PermissionDecision): boolean;
  respondQuestion(id: string, text: string, answers?: Record<string, string>): boolean;
  getPendingPermissions(): PendingPermission[];
  getSessionId(): string;
  getRequestedModel(): string;
  getPermissionMode(): PermissionMode;
  getLastResult(): AgentResult | null;
  waitForResult(): Promise<AgentResult>;
  isAlive(): boolean;
  end(): void;
}

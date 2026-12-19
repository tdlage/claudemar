import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { ExecutionInfo } from "../src/execution-manager.js";
import type { RequestContext } from "../src/server/middleware.js";

process.env.TELEGRAM_BOT_TOKEN ??= "test-token";
process.env.ALLOWED_CHAT_ID ??= "1";
process.env.CLAUDEMAR_DATA ??= mkdtempSync(resolve(tmpdir(), "claudemar-test-"));

const { buildOptions, usesClaudeAccount } = await import("../src/claude/options.js");
const { defaultLlmProfiles } = await import("../src/providers/llm.js");
const { canAccessExecution, canDriveExecution } = await import("../src/server/execution-access.js");

function optionsFor(identity: { username?: string; userId?: string }) {
  return buildOptions({
    profile: defaultLlmProfiles()[0],
    cwd: process.cwd(),
    target: { targetType: "agent", targetName: "vendas" },
    abortController: new AbortController(),
    canUseTool: async (_tool, input) => ({ behavior: "allow", updatedInput: input }),
    ...identity,
  });
}

async function preToolUseDecision(options: ReturnType<typeof buildOptions>, toolName: string): Promise<string | undefined> {
  const matcher = options.hooks?.PreToolUse?.[0];
  assert.ok(matcher);
  assert.ok(new RegExp(`^(?:${matcher.matcher})$`).test(toolName), `o matcher precisa alcançar ${toolName}`);
  const output = await matcher.hooks[0](
    { hook_event_name: "PreToolUse", session_id: "s", transcript_path: "", cwd: process.cwd(), tool_name: toolName, tool_input: {}, tool_use_id: "t" },
    "t",
    { signal: new AbortController().signal },
  );
  const specific = "hookSpecificOutput" in output ? output.hookSpecificOutput : undefined;
  return specific && specific.hookEventName === "PreToolUse" ? specific.permissionDecision : undefined;
}

for (const [label, identity] of [
  ["o admin do painel", { username: "admin" }],
  ["um agendamento do admin", {}],
] as const) {
  test(`${label} mantém os conectores e recursos da conta claude.ai`, () => {
    const options = optionsFor(identity);
    assert.equal(options.env?.ENABLE_CLAUDEAI_MCP_SERVERS, process.env.ENABLE_CLAUDEAI_MCP_SERVERS);
    assert.equal(options.settings, undefined);
    assert.equal(options.disallowedTools, undefined);
    assert.equal(options.hooks?.PreToolUse, undefined);
  });
}

for (const [label, identity] of [
  ["um usuário", { username: "ana", userId: "u1" }],
  ["um usuário chamado admin", { username: "admin", userId: "u1" }],
  ["o pipeline", { username: "pipeline:card-1" }],
  ["um agendamento sem dono", { username: "schedule:abc" }],
] as const) {
  test(`${label} nunca recebe conectores nem recursos da conta claude.ai`, async () => {
    const options = optionsFor(identity);
    assert.equal(options.env?.ENABLE_CLAUDEAI_MCP_SERVERS, "false");
    assert.deepEqual(options.settings, { disableClaudeAiConnectors: true });
    for (const tool of ["RemoteTrigger", "Projects", "Artifact", "PushNotification"]) {
      assert.ok(options.disallowedTools?.includes(tool), `esperava bloquear ${tool}`);
    }
    assert.equal(options.hooks?.PreToolUse?.[0].onFailure, "block");
    assert.equal(await preToolUseDecision(options, "mcp__claude_ai_Gmail__search_threads"), "deny");
    assert.equal(await preToolUseDecision(options, "RemoteTrigger"), "deny");
    assert.equal(options.hooks?.SubagentStart?.length, 1);
  });
}

test("só as tools da conta claude.ai são barradas", () => {
  for (const tool of ["mcp__claude_ai_Gmail__get_thread", "mcp__claude_ai_Google_Calendar__list_events", "RemoteTrigger", "DesignSync"]) {
    assert.equal(usesClaudeAccount(tool), true, tool);
  }
  for (const tool of ["Bash", "Read", "mcp__brain__raw_grep", "mcp__email__send_email", "mcp__gdrive__read", "CronCreate", "RemoteTriggerX"]) {
    assert.equal(usesClaudeAccount(tool), false, tool);
  }
});

const ana: RequestContext = { role: "user", userId: "u1", name: "ana", projects: ["alpha"], agents: ["vendas"], projectTabs: {} };
const execution = (overrides: Partial<ExecutionInfo>): ExecutionInfo => ({
  id: "e1",
  source: "web",
  targetType: "agent",
  targetName: "vendas",
  runtime: "claude",
  prompt: "",
  cwd: "/srv",
  status: "running",
  startedAt: new Date(),
  completedAt: null,
  output: "",
  result: null,
  error: null,
  pendingQuestion: null,
  planMode: false,
  streamOffset: 0,
  ...overrides,
} as ExecutionInfo);

test("um usuário vê, mas não comanda, a execução do admin em um agente compartilhado", () => {
  for (const owned of [execution({ username: "admin" }), execution({}), execution({ source: "schedule" })]) {
    assert.equal(canAccessExecution(ana, owned), true);
    assert.equal(canDriveExecution(ana, owned), false);
    assert.equal(canDriveExecution({ role: "admin" }, owned), true);
  }
});

test("um usuário não comanda a execução de outro usuário, nem pelo mesmo nome", () => {
  assert.equal(canDriveExecution(ana, execution({ username: "bia", userId: "u2" })), false);
  assert.equal(canDriveExecution(ana, execution({ username: "ana", userId: "u2" })), false);
  assert.equal(canDriveExecution(ana, execution({ username: "ana", userId: "u1" })), true);
});

test("identidades sintéticas seguem abertas a quem tem acesso ao alvo", () => {
  const pipeline = execution({ targetType: "project", targetName: "alpha", username: "pipeline:card-1", source: "pipeline" });
  assert.equal(canDriveExecution(ana, pipeline), true);
  assert.equal(canDriveExecution(ana, { ...pipeline, targetName: "beta" }), false);
  assert.equal(canDriveExecution(undefined, pipeline), false);
  assert.equal(canDriveExecution(ana, undefined), false);
});

for (const [label, identity] of [
  ["um usuário", { username: "ana", userId: "u1" }],
  ["o pipeline", { username: "pipeline:card-1" }],
  ["um agendamento sem dono", { username: "schedule:abc" }],
] as const) {
  test(`${label} recebe os conectores e recursos claude.ai quando o alvo tem conta dedicada`, () => {
    const options = buildOptions({
      profile: defaultLlmProfiles()[0],
      cwd: process.cwd(),
      target: { targetType: "agent", targetName: "vendas" },
      abortController: new AbortController(),
      canUseTool: async (_tool, input) => ({ behavior: "allow", updatedInput: input }),
      claudeAccount: { configDir: "/srv/contas/vendas", dedicated: true },
      ...identity,
    });
    assert.notEqual(options.env?.ENABLE_CLAUDEAI_MCP_SERVERS, "false");
    assert.equal(options.settings, undefined);
    assert.equal(options.disallowedTools, undefined);
    assert.equal(options.hooks?.PreToolUse, undefined);
  });

  test(`${label} continua sem os conectores claude.ai numa conta do pool`, async () => {
    const options = buildOptions({
      profile: defaultLlmProfiles()[0],
      cwd: process.cwd(),
      target: { targetType: "agent", targetName: "vendas" },
      abortController: new AbortController(),
      canUseTool: async (_tool, input) => ({ behavior: "allow", updatedInput: input }),
      claudeAccount: { configDir: null, dedicated: false },
      ...identity,
    });
    assert.equal(options.env?.ENABLE_CLAUDEAI_MCP_SERVERS, "false");
    assert.deepEqual(options.settings, { disableClaudeAiConnectors: true });
    assert.equal(await preToolUseDecision(options, "mcp__claude_ai_Gmail__search_threads"), "deny");
  });
}

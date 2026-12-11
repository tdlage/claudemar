import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

process.env.TELEGRAM_BOT_TOKEN ??= "test-token";
process.env.ALLOWED_CHAT_ID ??= "1";
process.env.CLAUDEMAR_DATA ??= mkdtempSync(resolve(tmpdir(), "claudemar-test-"));
process.env.DASHBOARD_PORT = "4321";

const { sharedHostInstruction } = await import("../src/runtime/shared-host.js");
const { buildSystemAppend } = await import("../src/runtime/system-append.js");
const { buildOptions } = await import("../src/claude/options.js");
const { defaultLlmProfiles } = await import("../src/providers/llm.js");

test("a instrução identifica o processo hospedeiro e a porta do painel", () => {
  const instruction = sharedHostInstruction();
  assert.match(instruction, new RegExp(`PID ${process.pid}\\b`));
  assert.match(instruction, /porta 4321\b/);
  assert.match(instruction, /Encerre apenas processos que você mesmo iniciou/);
  for (const forbidden of ["pkill -f", "killall node", "kill -9 -1", "lsof -ti:PORTA"]) {
    assert.ok(instruction.includes(forbidden), `esperava citar ${forbidden}`);
  }
});

for (const targetType of ["project", "agent", "orchestrator"]) {
  test(`toda sessão de ${targetType} recebe a instrução, mesmo sem a de isolamento`, () => {
    const params = { cwd: process.env.CLAUDEMAR_DATA!, target: { targetType, targetName: "test" } };
    assert.ok(buildSystemAppend(params).includes(sharedHostInstruction()));
    assert.ok(buildSystemAppend({ ...params, skipIsolationInstruction: true }).includes(sharedHostInstruction()));
  });
}

test("sessões Claude levam a instrução no system prompt e a entregam aos subagentes", async () => {
  const options = buildOptions({
    profile: defaultLlmProfiles()[0],
    cwd: process.cwd(),
    target: { targetType: "project", targetName: "app" },
    abortController: new AbortController(),
    canUseTool: async (_tool, input) => ({ behavior: "allow", updatedInput: input }),
  });

  const systemPrompt = options.systemPrompt;
  assert.ok(systemPrompt && typeof systemPrompt === "object" && "append" in systemPrompt);
  assert.ok(systemPrompt.append?.includes(sharedHostInstruction()));

  const matchers = options.hooks?.SubagentStart;
  assert.equal(matchers?.length, 1);
  const output = await matchers[0].hooks[0](
    { hook_event_name: "SubagentStart", session_id: "s", transcript_path: "", cwd: process.cwd(), agent_id: "a", agent_type: "general-purpose" },
    undefined,
    { signal: new AbortController().signal },
  );
  assert.deepEqual(output, {
    hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext: sharedHostInstruction() },
  });
});

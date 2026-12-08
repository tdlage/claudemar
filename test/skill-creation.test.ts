import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import type { Server } from "node:http";
import express from "express";

const output = resolve(import.meta.dirname, "../../.output/skill-creation");
mkdirSync(output, { recursive: true });
const data = mkdtempSync(resolve(output, "data-"));
process.env.TELEGRAM_BOT_TOKEN = "test-token";
process.env.ALLOWED_CHAT_ID = "1";
process.env.CLAUDEMAR_DATA = data;

const { buildSkillCreationPrompt } = await import("../src/agents/skill-creation.js");
const { historyEntries, renderSessionRecord } = await import("../src/agents/skill-session-record.js");
const { buildOptions } = await import("../src/claude/options.js");
const { executionsRouter } = await import("../src/server/routes/executions.js");

mkdirSync(resolve(data, "agents/vendas"), { recursive: true });
const app = express();
app.use((req, _res, next) => { req.ctx = { role: "admin" }; next(); });
app.use(express.json(), executionsRouter);
const server = await new Promise<Server>((done) => {
  const listening = app.listen(0, "127.0.0.1", () => done(listening));
});
const address = server.address();
assert.ok(address && typeof address !== "string");
const url = `http://127.0.0.1:${address.port}`;

after(() => {
  server.close();
  rmSync(data, { recursive: true, force: true });
});

async function start(body: Record<string, unknown>): Promise<{ status: number; error: string }> {
  const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt: "Resumir vendas.", ...body }) });
  return { status: response.status, error: ((await response.json()) as { error: string }).error };
}

test("skill creation is refused outside agents and with a malformed request", async () => {
  const invalid = { status: 400, error: "Pedido de criação de skill inválido" };
  assert.deepEqual(await start({ targetType: "orchestrator", skillCreation: {} }), invalid);
  assert.deepEqual(await start({ targetType: "agent", targetName: "vendas", skillCreation: "sim" }), invalid);
  assert.deepEqual(await start({ targetType: "agent", targetName: "vendas", skillCreation: null }), invalid);
  assert.deepEqual(await start({ targetType: "agent", targetName: "vendas", skillCreation: { sourceSessionId: 7 } }), invalid);
});

const base = {
  request: "  Resumir a planilha de vendas por região.  ",
  agentRoot: "/data/agents/vendas",
  skillDir: "/data/agents/vendas/.claude/skill-creator/skills/skill-creator",
  existingSkills: ["post-social", "relatorio-semanal"],
  source: null,
};

test("on Claude the request invokes the plugin skill and carries the user's words", () => {
  const prompt = buildSkillCreationPrompt({ ...base, runtime: "claude" });
  assert.match(prompt, /^\/anthropic:skill-creator Crie uma skill nova/);
  assert.match(prompt, /Pedido do usuário:\nResumir a planilha de vendas por região\.\n/);
  assert.match(prompt, /AskUserQuestion/);
  assert.match(prompt, /\/data\/agents\/vendas\/\.claude\/skills\/<nome-da-skill>\//);
  assert.match(prompt, /\/data\/agents\/vendas\/output\/skill-creator\/<nome-da-skill>\//);
  assert.match(prompt, /já estão em uso neste agente: post-social, relatorio-semanal\./);
  assert.doesNotMatch(prompt, /embutida do Codex|não há subagentes/);
});

test("on Codex the skill is pointed to by path and the built-in creator is ruled out", () => {
  const prompt = buildSkillCreationPrompt({ ...base, runtime: "codex", existingSkills: [] });
  assert.doesNotMatch(prompt, /^\//);
  assert.match(prompt, /Leia \/data\/agents\/vendas\/\.claude\/skill-creator\/skills\/skill-creator\/SKILL\.md inteiro/);
  assert.match(prompt, /Não use a skill skill-creator embutida do Codex/);
  assert.match(prompt, /mcp__user_input__request_user_input/);
  assert.match(prompt, /não há subagentes nem o comando claude/);
  assert.doesNotMatch(prompt, /já estão em uso/);
});

test("a source session adds its history file before the environment notes", () => {
  const prompt = buildSkillCreationPrompt({
    ...base,
    runtime: "claude",
    source: { sessionName: "Fechamento de março", path: "/data/agents/vendas/.claude/skill-sources/sessao-abc.md" },
  });
  const history = prompt.indexOf('A sessão "Fechamento de março"');
  assert.ok(history > prompt.indexOf("Pedido do usuário:"));
  assert.ok(history < prompt.indexOf("Sobre este ambiente"));
  assert.match(prompt, /O histórico dela está em \/data\/agents\/vendas\/\.claude\/skill-sources\/sessao-abc\.md:/);
});

test("the session record keeps the order of requests, answers and actions", () => {
  const markdown = renderSessionRecord({
    agentName: "vendas",
    sessionName: "Fechamento de março",
    runtime: "codex",
    complete: true,
    entries: [
      { kind: "user", at: "2026-12-01T14:03:20.000Z", text: "Resuma a planilha de março." },
      { kind: "assistant", at: "2026-12-01T14:03:25.000Z", text: "Vou ler a planilha." },
      { kind: "action", at: null, action: { kind: "command", detail: "python - <<'PY'\nprint(\"```\")\nPY" } },
      { kind: "action", at: null, action: { kind: "write", detail: "output/resumo.md" } },
      { kind: "user", at: null, text: "Agrupe por região." },
      { kind: "action", at: null, action: { kind: "edit", detail: "output/resumo.md" } },
    ],
  });
  assert.match(markdown, /^# Histórico da sessão "Fechamento de março"\n/);
  assert.match(markdown, /- Runtime: Codex\n- Origem: transcript completo da sessão/);
  const order = ["## Usuário · 2026-12-01 14:03 UTC", "Resuma a planilha de março.", "## Agente · 2026-12-01 14:03 UTC", "Vou ler a planilha.", "**Comando executado**", "**Arquivo criado ou reescrito:** `output/resumo.md`", "## Usuário\n", "Agrupe por região.", "## Agente\n", "**Arquivo editado:** `output/resumo.md`"];
  let cursor = -1;
  for (const piece of order) {
    const found = markdown.indexOf(piece, cursor + 1);
    assert.ok(found > cursor, `"${piece}" fora de ordem`);
    cursor = found;
  }
  assert.match(markdown, /````\npython - <<'PY'\nprint\("```"\)\nPY\n````/);
});

test("very long entries are clipped with an explicit marker", () => {
  const markdown = renderSessionRecord({
    agentName: "vendas",
    sessionName: "Longa",
    runtime: "claude",
    complete: true,
    entries: [{ kind: "assistant", at: null, text: `início ${"x".repeat(40_000)} fim` }],
  });
  assert.match(markdown, /\[… 10011 caracteres omitidos …\]/);
  assert.match(markdown, /início x/);
  assert.match(markdown, /x fim\n$/);
});

test("without a transcript the execution history still yields requests, actions and answers", () => {
  const entries = historyEntries([
    {
      id: "1",
      prompt: "Resuma a planilha.",
      targetType: "agent",
      targetName: "vendas",
      status: "completed",
      startedAt: "2026-12-01T14:00:00.000Z",
      completedAt: "2026-12-01T14:01:00.000Z",
      costUsd: 0,
      totalTokens: 0,
      durationMs: 0,
      source: "web",
      output: "Lendo a planilha.\n> Bash python resumo.py\n> Write output/resumo.md\nResumo pronto.",
    },
  ]);
  assert.deepEqual(entries, [
    { kind: "user", at: "2026-12-01T14:00:00.000Z", text: "Resuma a planilha." },
    { kind: "action", at: null, action: { kind: "command", detail: "python resumo.py" } },
    { kind: "action", at: null, action: { kind: "write", detail: "output/resumo.md" } },
    { kind: "assistant", at: "2026-12-01T14:01:00.000Z", text: "Lendo a planilha.\nResumo pronto." },
  ]);
  const markdown = renderSessionRecord({ agentName: "vendas", sessionName: "Admin 3", runtime: "claude", complete: false, entries });
  assert.match(markdown, /Origem: registro das execuções/);
});

test("session plugins reach the Claude SDK as local plugins", () => {
  const params = {
    profile: { id: "p", label: "p", runtime: "claude" as const, baseUrl: "", tokenEnv: "", extraEnv: "", autoCompactWindow: "" } as never,
    cwd: data,
    target: { targetType: "agent" as const, targetName: "vendas" },
    abortController: new AbortController(),
    canUseTool: (async () => ({ behavior: "allow" as const, updatedInput: {} })) as never,
  };
  assert.deepEqual(buildOptions({ ...params, plugins: ["/data/agents/vendas/.claude/skill-creator"] }).plugins, [
    { type: "local", path: "/data/agents/vendas/.claude/skill-creator" },
  ]);
  assert.equal(buildOptions(params).plugins, undefined);
});

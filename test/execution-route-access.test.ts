import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import express from "express";
import type { ExecutionInfo, StartExecutionOpts } from "../src/execution-manager.js";
import type { QueueItem } from "../src/queue.js";
import type { RequestContext } from "../src/server/middleware.js";

const root = mkdtempSync(resolve(tmpdir(), "claudemar-route-access-"));
Object.assign(process.env, { TELEGRAM_BOT_TOKEN: "test-token", ALLOWED_CHAT_ID: "1", QDRANT_URL: "", CLAUDEMAR_DATA: root, BRAIN_ROOT: resolve(root, "brain") });
const { executionsRouter } = await import("../src/server/routes/executions.js");
const { executionManager } = await import("../src/execution-manager.js");
const { commandQueue } = await import("../src/queue.js");
const { drainAllQueues, drainTargetQueue } = await import("../src/queue-drain.js");
const { sessionNamesManager } = await import("../src/session-names-manager.js");
const { closePool, getPool } = await import("../src/database.js");

const ana: RequestContext = { role: "user", userId: "ana", name: "Ana", agents: ["Beth"], projects: [], projectTabs: {} };
const admin: RequestContext = { role: "admin" };
const active = (executionManager as unknown as { active: Map<string, unknown> }).active;
const queues = (commandQueue as unknown as { queues: Map<string, QueueItem[]> }).queues;
const sessions: Record<string, string[]> = { "agent:Beth": ["s-beth"], "agent:Nina": ["s-nina"] };
let ctx: RequestContext = ana;
let server: Server;
let url: string;

before(async () => {
  for (const name of ["Beth", "Nina"]) mkdirSync(resolve(root, "agents", name), { recursive: true });
  getPool().execute = (async (sql: string, values: string[] = []) => {
    if (!sql.includes("SELECT DISTINCT session_id")) return [/^\s*SELECT/.test(sql) ? [] : { insertId: 9, affectedRows: 1 }, []];
    const rows: { session_id: string }[] = [];
    for (let i = 0; i < values.length; i += 2) rows.push(...(sessions[`${values[i]}:${values[i + 1]}`] ?? []).map((session_id) => ({ session_id })));
    return [rows, []];
  }) as never;
  await sessionNamesManager.setName("s-beth", "Da Beth");
  await sessionNamesManager.setName("s-nina", "Da Nina");
  const app = express();
  app.use((req, _res, next) => { req.ctx = ctx; next(); });
  app.use(express.json(), executionsRouter);
  server = await new Promise<Server>((done) => {
    const listening = app.listen(0, "127.0.0.1", () => done(listening));
  });
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise((done) => server.close(done));
  await closePool();
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  ctx = ana;
  active.clear();
  queues.clear();
});

async function send(method: string, path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${url}${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

function queued(seqId: number, targetName: string, userId: string): QueueItem {
  const item = { id: `q${seqId}`, seqId, targetType: "agent", targetName, prompt: `pedido ${seqId}`, source: "web", cwd: root, username: userId, userId, enqueuedAt: "" } as QueueItem;
  queues.set(`agent:${targetName}`, [...(queues.get(`agent:${targetName}`) ?? []), item]);
  return item;
}

function running(targetName: string, username: string): string {
  const id = randomUUID();
  const info = { id, source: "web", targetType: "agent", targetName, username, prompt: "p", cwd: root, status: "running", startedAt: new Date(), completedAt: null, output: "", pendingQuestion: null } as unknown as ExecutionInfo;
  active.set(id, { info, opts: info, sessionKey: "k", session: { interrupt: async () => {}, getSessionId: () => "" } });
  return id;
}

test("parar exige acesso ao alvo da execução", async () => {
  const hidden = running("Nina", "Bia");
  assert.equal((await send("POST", `/${hidden}/stop`)).status, 404);
  assert.equal(active.has(hidden), true);
  const shared = running("Beth", "Bia");
  assert.equal((await send("POST", `/${shared}/stop`)).status, 200);
  ctx = admin;
  assert.equal((await send("POST", `/${hidden}/stop`)).status, 200);
});

test("a fila só mostra os alvos do usuário, e só o dono ou o admin remove", async () => {
  queued(1, "Beth", "ana");
  queued(2, "Beth", "bia");
  queued(3, "Nina", "bia");
  const list = async () => ((await send("GET", "/queue")).body as unknown as QueueItem[]).map((item) => item.seqId);
  assert.deepEqual(await list(), [1, 2]);
  assert.equal((await send("DELETE", "/queue/3")).status, 404);
  assert.equal((await send("DELETE", "/queue/2")).status, 403);
  assert.deepEqual(await send("DELETE", "/queue/1"), { status: 200, body: { removed: true } });
  ctx = admin;
  assert.equal((await send("DELETE", "/queue/2")).status, 200);
  assert.deepEqual(await list(), [3]);
});

test("sessões de um alvo alheio não são lidas, trocadas, renomeadas, apagadas nem retomadas", async () => {
  for (const [method, path, body] of [
    ["GET", "/session/agent/Nina"], ["PUT", "/session/agent/Nina", { sessionId: "s-nina" }], ["DELETE", "/session/agent/Nina"],
    ["PATCH", "/session/agent/Nina/rename", { sessionId: "s-nina", name: "x" }],
  ] as [string, string, unknown?][]) assert.equal((await send(method, path, body)).status, 403, `${method} ${path}`);
  assert.equal((await send("PUT", "/session/agent/Beth", { sessionId: "s-nina" })).status, 404);
  assert.equal((await send("PATCH", "/session/agent/Beth/rename", { sessionId: "s-nina", name: "x" })).status, 404);
  assert.equal((await send("DELETE", "/session-entry/s-nina")).status, 404);
  assert.equal((await send("POST", "/", { targetType: "agent", targetName: "Beth", prompt: "oi", resumeSessionId: "s-nina" })).status, 404);
  assert.equal(sessionNamesManager.getName("s-nina"), "Da Nina");
  assert.deepEqual((await send("GET", "/session-names")).body, { "s-beth": "Da Beth" });

  assert.equal((await send("PUT", "/session/agent/Beth", { sessionId: "s-beth" })).status, 200);
  assert.equal((await send("PATCH", "/session/agent/Beth/rename", { sessionId: "s-beth", name: "Nova" })).status, 200);
  assert.equal(sessionNamesManager.getName("s-beth"), "Nova");
  ctx = admin;
  assert.deepEqual((await send("GET", "/session-names")).body, { "s-beth": "Nova", "s-nina": "Da Nina" });
});

test("a fila guardada anda ao iniciar o serviço, um pedido por alvo livre", async (t) => {
  const started: string[] = [];
  t.mock.method(executionManager, "startExecution", (opts: StartExecutionOpts) => { started.push(opts.prompt); return opts.prompt; });
  queued(1, "Beth", "ana");
  queued(2, "Beth", "ana");
  queued(3, "Nina", "bia");
  running("Nina", "Bia");
  await drainAllQueues();
  assert.deepEqual(started, ["pedido 1"]);
  await Promise.all([drainTargetQueue("agent", "Beth"), drainTargetQueue("agent", "Beth")]);
  assert.deepEqual(started, ["pedido 1", "pedido 2"]);
  assert.deepEqual(commandQueue.getAll().map((item) => item.seqId), [3]);
});

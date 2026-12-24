import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import express from "express";
import { auth, refreshAuthorization, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { ExecutionInfo, StartExecutionOpts } from "../src/execution-manager.js";
import type { PendingQuestion } from "../src/providers/types.js";
import type { User } from "../src/users-manager.js";

const root = mkdtempSync(resolve(tmpdir(), "claudemar-connector-"));
const mysqlPort = process.env.TEST_MYSQL_PORT;
const port = await new Promise<number>((done) => {
  const probe = createServer().listen(0, "127.0.0.1", () => {
    const { port: free } = probe.address() as AddressInfo;
    probe.close(() => done(free));
  });
});
const origin = `http://127.0.0.1:${port}`;
Object.assign(process.env, {
  TELEGRAM_BOT_TOKEN: "test-token", ALLOWED_CHAT_ID: "1", CLAUDEMAR_DATA: root, BRAIN_ROOT: resolve(root, "brain"), BRAIN_USERS_ROOT: resolve(root, "brain-users"),
  QDRANT_URL: "", JEV_API_KEY: "", DASHBOARD_TOKEN: "admin-dashboard-token", PUBLIC_BASE_URL: origin, ANTHROPIC_API_KEY: "test",
  ...(mysqlPort ? { MYSQL_HOST: "127.0.0.1", MYSQL_PORT: mysqlPort, MYSQL_USER: "root", MYSQL_PASSWORD: "test", MYSQL_DATABASE: "claudemar_test" } : {}),
});
const { connectorStore } = await import("../src/connector/store.js");
const { connectorRouter, mountConnectorPublicRoutes } = await import("../src/server/routes/connector.js");
const { authMiddleware } = await import("../src/server/middleware.js");
const { executionManager } = await import("../src/execution-manager.js");
const { commandQueue } = await import("../src/queue.js");
const { usersManager } = await import("../src/users-manager.js");
const { closePool, getPool } = await import("../src/database.js");
const { runDataMigrations } = await import("../src/data-migration.js");
const { compactOutput, formatToolUse, summarizeOutput } = await import("../src/providers/format.js");
const { usersRouter } = await import("../src/server/routes/users.js");
const { passkeyManager } = await import("../src/server/passkey-manager.js");
const { installMemoryConnectorStore } = await import("./support/memory-connector-store.js");

const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const MCP_URL = `${origin}/api/connector/mcp`;
const ADMIN = "admin-dashboard-token";
const beth = { type: "agent", name: "Beth" };
const nina = { type: "agent", name: "Nina" };
const site = { type: "project", name: "site" };

const users = (usersManager as unknown as { users: Map<string, User> }).users;
const active = (executionManager as unknown as { active: Map<string, unknown> }).active;
const pendingQuestions = (executionManager as unknown as { pendingQuestions: Map<string, unknown> }).pendingQuestions;
const recent = (executionManager as unknown as { recent: ExecutionInfo[] }).recent;

function user(id: string, name: string, agents: string[], projects: string[] = []): User {
  return { id, name, email: `${id}@test`, token: `token-${id}`, projects, agents, projectTabs: {}, createdAt: "" };
}

let server: Server;
let testNumber = 0;

before(async () => {
  for (const dir of ["agents/Beth", "agents/Nina", "projects/site", "projects/secreto"]) mkdirSync(resolve(root, dir), { recursive: true });
  if (mysqlPort) {
    await runDataMigrations();
    for (const table of ["connector_clients", "connector_actions"]) await getPool().query(`DELETE FROM ${table}`);
  } else {
    installMemoryConnectorStore();
    getPool().execute = (async (sql: string) => [/^\s*SELECT/.test(sql) ? [] : { insertId: 1, affectedRows: 1 }, []]) as never;
  }
  const app = express();
  app.use((req, _res, next) => {
    Object.defineProperty(req, "ip", { value: `10.0.0.${testNumber}` });
    next();
  });
  mountConnectorPublicRoutes(app);
  app.use("/api", authMiddleware);
  app.use("/api/connector", express.json(), connectorRouter);
  app.use("/api/users", express.json(), usersRouter);
  server = await new Promise<Server>((done) => {
    const listening = app.listen(port, "127.0.0.1", () => done(listening));
  });
});

after(async () => {
  await new Promise((done) => server.close(done));
  await closePool();
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  testNumber++;
  users.clear();
  users.set("ana", user("ana", "Ana", ["Beth"], ["site"]));
  users.set("bia", user("bia", "Bia", ["Beth", "Nina"]));
  active.clear();
  pendingQuestions.clear();
  recent.length = 0;
});

class ClaudeClient implements OAuthClientProvider {
  redirectUrl = CALLBACK;
  clientMetadata = { client_name: "Claude", redirect_uris: [CALLBACK], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] };
  information: OAuthClientInformationMixed | undefined;
  stored: OAuthTokens | undefined;
  verifier = "";
  authorizeUrl: URL | null = null;
  readonly sentState = randomUUID();
  state() { return this.sentState; }
  clientInformation() { return this.information; }
  saveClientInformation(information: OAuthClientInformationMixed) { this.information = information; }
  tokens() { return this.stored; }
  saveTokens(tokens: OAuthTokens) { this.stored = tokens; }
  redirectToAuthorization(url: URL) { this.authorizeUrl = url; }
  saveCodeVerifier(verifier: string) { this.verifier = verifier; }
  codeVerifier() { return this.verifier; }
}

function panel(token: string, path: string, method = "GET", body?: unknown): Promise<Response> {
  return fetch(`${origin}/api/connector${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function startAuthorization(claude: ClaudeClient): Promise<string> {
  assert.equal(await auth(claude, { serverUrl: MCP_URL }), "REDIRECT");
  const response = await fetch(claude.authorizeUrl!, { redirect: "manual" });
  assert.equal(response.status, 302);
  const consent = new URL(response.headers.get("location")!);
  assert.equal(consent.origin + consent.pathname, `${origin}/connect/claude`);
  return consent.searchParams.get("request")!;
}

async function approve(claude: ClaudeClient, dashboardToken: string, targets: unknown[], canAct: boolean, autoApprove = false): Promise<string> {
  const request = await startAuthorization(claude);
  const response = await panel(dashboardToken, `/authorizations/${request}/approve`, "POST", { targets, canAct, autoApprove });
  assert.equal(response.status, 200);
  const callback = new URL(((await response.json()) as { redirectUrl: string }).redirectUrl);
  assert.equal(callback.origin + callback.pathname, CALLBACK);
  assert.equal(callback.searchParams.get("state"), claude.sentState);
  return callback.searchParams.get("code")!;
}

async function connectClaude(dashboardToken: string, targets: unknown[], canAct: boolean, autoApprove = false): Promise<ClaudeClient> {
  const claude = new ClaudeClient();
  const code = await approve(claude, dashboardToken, targets, canAct, autoApprove);
  assert.equal(await auth(claude, { serverUrl: MCP_URL, authorizationCode: code }), "AUTHORIZED");
  return claude;
}

async function withMcp<T>(claude: ClaudeClient, run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ name: "claude", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(MCP_URL), { requestInit: { headers: { authorization: `Bearer ${claude.stored!.access_token}` } } }));
  try {
    return await run(client);
  } finally {
    await client.close();
  }
}

interface ToolResult { isError?: boolean; structuredContent?: Record<string, unknown>; content: { text: string }[] }

function call(claude: ClaudeClient, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  return withMcp(claude, async (client) => await client.callTool({ name, arguments: args }) as unknown as ToolResult);
}

function status(claude: ClaudeClient, target: { type: string; name: string }): Promise<ToolResult> {
  return call(claude, "target_status", { target_type: target.type, target_name: target.name });
}

function rawMcp(token?: string): Promise<Response> {
  return fetch(MCP_URL, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
}

const question: PendingQuestion = {
  toolUseId: "q-1",
  questions: [{ header: "Deploy", question: "Publicar agora?", options: [{ label: "Sim", description: "" }, { label: "Não", description: "" }], multiSelect: false }],
};

interface RunningExecution { info: ExecutionInfo; sent: unknown[]; answers: unknown[] }

function runExecution(target: { type: string; name: string }, owner: { username: string; userId?: string }, extra: Partial<ExecutionInfo> = {}, permissionMode = "default"): RunningExecution {
  const info = {
    id: randomUUID(), source: "web", targetType: target.type, targetName: target.name, runtime: "claude", ...owner, prompt: "Revisar o texto", cwd: root,
    status: "running", startedAt: new Date(), completedAt: null, output: "", result: null, error: null, pendingQuestion: null, planMode: false, streamOffset: 0, ...extra,
  } as ExecutionInfo;
  const running: RunningExecution = { info, sent: [], answers: [] };
  const session = {
    appendUserMessage: (text: unknown) => { running.sent.push(text); return true; },
    respondQuestion: (id: string, text: string, answers: unknown) => { running.answers.push({ id, text, answers }); return true; },
    getPendingPermissions: () => [],
    getPermissionMode: () => permissionMode,
  };
  const opts = { source: "web", targetType: target.type, targetName: target.name, prompt: info.prompt, cwd: root, ...owner };
  active.set(info.id, { info, session, opts, sessionKey: "" });
  if (info.pendingQuestion) pendingQuestions.set(info.id, { info, opts });
  return running;
}

test("sem token o MCP aponta para a descoberta OAuth; tokens do painel não entram", async () => {
  const anonymous = await rawMcp();
  assert.equal(anonymous.status, 401);
  assert.match(anonymous.headers.get("www-authenticate")!, new RegExp(`resource_metadata="${origin}/.well-known/oauth-protected-resource/api/connector/mcp"`));
  const metadata = await (await fetch(`${origin}/.well-known/oauth-protected-resource/api/connector/mcp`)).json() as { resource: string; authorization_servers: string[] };
  assert.equal(metadata.resource, MCP_URL);
  const server = await (await fetch(`${origin}/.well-known/oauth-authorization-server`)).json() as Record<string, unknown>;
  assert.deepEqual([server.issuer, server.code_challenge_methods_supported, server.token_endpoint_auth_methods_supported], [origin, ["S256"], ["none"]]);
  assert.deepEqual(metadata.authorization_servers, [origin]);
  assert.equal((await fetch(`${origin}/.well-known/openid-configuration`)).status, 404);
  assert.equal((await rawMcp(ADMIN)).status, 401);
  assert.equal((await rawMcp("token-ana")).status, 401);
});

test("só o callback oficial do Claude pode ser registrado, e o cliente não recebe segredo", async () => {
  const register = (redirect_uris: string[]) => fetch(`${origin}/api/connector/oauth/register`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "x", redirect_uris }),
  });
  for (const uri of ["https://evil.test/cb", "https://claude.ai.evil.test/api/mcp/auth_callback", "https://claude.ai/outra", "http://localhost/cb"]) {
    assert.equal((await register([uri])).status, 400, uri);
  }
  const response = await register([...Array.from({ length: 500 }, () => CALLBACK), "https://evil.test/cb"]);
  assert.equal(response.status, 201);
  const client = await response.json() as Record<string, unknown>;
  assert.deepEqual(client.redirect_uris, [CALLBACK]);
  assert.equal(client.client_secret, undefined);
});

test("usuário comum só vê e libera o que é dele, e o somente leitura não oferece ações", async () => {
  const claude = new ClaudeClient();
  const request = await startAuthorization(claude);
  assert.equal((await fetch(`${origin}/api/connector/authorizations/${request}`)).status, 401);
  const view = await (await panel("token-ana", `/authorizations/${request}`)).json() as { targets: unknown; identity: string; admin: boolean };
  assert.deepEqual(view.targets, [beth, site]);
  assert.deepEqual([view.identity, view.admin], ["Ana", false]);
  assert.equal((await panel("token-ana", `/authorizations/${request}/approve`, "POST", { targets: [nina], canAct: true })).status, 403);
  assert.equal((await panel("token-ana", `/authorizations/${request}/approve`, "POST", { targets: [], canAct: true })).status, 400);

  const connected = await connectClaude("token-ana", [beth], false);
  assert.equal(connected.stored!.scope, "claudemar.read");
  const tools = await withMcp(connected, async (client) => (await client.listTools()).tools);
  assert.deepEqual(tools.map((tool) => tool.name).sort(), ["list_targets", "target_status"]);
  assert.ok(tools.every((tool) => tool.annotations?.readOnlyHint === true));
  const { targets } = (await call(connected, "list_targets")).structuredContent as { targets: { target: unknown; state: string }[] };
  assert.deepEqual(targets.map((entry) => [entry.target, entry.state]), [[beth, "idle"]]);
  for (const target of [site, nina, { type: "project", name: "secreto" }]) assert.equal((await status(connected, target)).isError, true, target.name);
  assert.equal((await call(connected, "send_request", { target_type: "agent", target_name: "Beth", text: "oi" })).isError, true);
});

test("projeto sem a aba de conversa não pode ser liberado", async () => {
  users.set("ana", { ...user("ana", "Ana", [], ["site"]), projectTabs: { site: ["pipeline"] } });
  const request = await startAuthorization(new ClaudeClient());
  const view = await (await panel("token-ana", `/authorizations/${request}`)).json() as { targets: unknown[] };
  assert.deepEqual(view.targets, []);
});

test("o andamento traz a última fala e a etapa sem expor o comando executado", async () => {
  const claude = await connectClaude("token-ana", [beth], false);
  const output = `Vou rodar os testes.${formatToolUse("Bash", { command: "API_KEY=segredo\nnpm test" })}Tudo certo.${formatToolUse("Edit", { file_path: "/home/x/src/app.ts" })}`;
  runExecution(beth, { username: "Ana", userId: "ana" }, { output });
  const editing = (await status(claude, beth)).structuredContent!;
  assert.deepEqual([editing.state, editing.state_label, editing.message, editing.step], ["running", "Trabalhando", "Tudo certo.", "Edit src/app.ts"]);
  assert.equal(editing.open_url, `${origin}/agents/Beth`);
  assert.equal(editing.request_url, null);
  active.clear();
  runExecution(beth, { username: "Ana", userId: "ana" }, { output: `Rodando.${formatToolUse("Bash", { command: "API_KEY=segredo\nnpm test" })}` });
  const running = await status(claude, beth);
  assert.equal(running.structuredContent!.step, "Bash");
  assert.doesNotMatch(running.content[0].text, /segredo/);
});

test("pedido entra na própria execução, vai para a fila se o agente está com outra pessoa e senão começa", async (t) => {
  const started: StartExecutionOpts[] = [];
  t.mock.method(executionManager, "startExecution", (opts: StartExecutionOpts) => { started.push(opts); return "novo"; });
  const queued: Record<string, unknown>[] = [];
  t.mock.method(commandQueue, "enqueue", async (item: Record<string, unknown>) => { queued.push(item); return { ...item, id: "f", seqId: 1 }; });
  const claude = await connectClaude("token-ana", [beth], true);
  const send = async (text: string, extra = {}) => (await call(claude, "send_request", { target_type: "agent", target_name: "Beth", text, ...extra })).structuredContent?.outcome;

  assert.equal(await send("Escreva o resumo"), "started");
  assert.deepEqual(
    [started[0].username, started[0].userId, started[0].targetName, started[0].prompt, started[0].permissionMode, started[0].source, started[0].skipIsolationInstruction],
    ["Ana", "ana", "Beth", "Escreva o resumo", "default", "web", false],
  );
  const others = runExecution(beth, { username: "Bia", userId: "bia" });
  assert.equal(await send("Depois disso"), "queued");
  assert.deepEqual([queued[0].username, queued[0].prompt, others.sent.length], ["Ana", "Depois disso", 0]);
  const own = runExecution(beth, { username: "Ana", userId: "ana" });
  assert.equal(await send("Mais curto"), "sent");
  assert.deepEqual(own.sent, ["Mais curto"]);
  assert.equal(await send("Outro assunto", { new_conversation: true }), "queued");
  assert.equal(queued[1].resumeSessionId, null);

  const { actions } = await (await panel("token-ana", "/")).json() as { actions: { tool: string; summary: string; ok: boolean }[] };
  assert.deepEqual(actions.slice(0, 4).map((action) => action.summary), ["Outro assunto", "Mais curto", "Depois disso", "Escreva o resumo"]);
  assert.ok(actions.every((action) => action.ok));
});

test("o admin não injeta pedido na execução de um usuário nem do pipeline", async (t) => {
  const queued: unknown[] = [];
  t.mock.method(commandQueue, "enqueue", async (item: object) => { queued.push(item); return { ...item, id: "f", seqId: 1 }; });
  const claude = await connectClaude(ADMIN, [beth, site], true);
  const ana = runExecution(beth, { username: "Ana", userId: "ana" });
  const pipeline = runExecution(site, { username: "pipeline:card" });
  for (const target of [beth, site]) {
    const result = await call(claude, "send_request", { target_type: target.type, target_name: target.name, text: "oi" });
    assert.equal(result.structuredContent?.outcome, "queued");
  }
  assert.deepEqual([ana.sent.length, pipeline.sent.length, queued.length], [0, 0, 2]);
});

test("pergunta é respondida uma vez, só pelo dono e só enquanto for a atual", async () => {
  const claude = await connectClaude("token-ana", [beth], true);
  const own = runExecution(beth, { username: "Ana", userId: "ana" }, { pendingQuestion: question });
  const shown = (await status(claude, beth)).structuredContent as { state: string; question: { execution_id: string; question_id: string; items: unknown[] } };
  assert.equal(shown.state, "waiting_answer");
  const requestUrl = new URL((shown as unknown as { request_url: string }).request_url);
  assert.equal(requestUrl.origin + requestUrl.pathname, "https://claude.ai/new");
  assert.match(requestUrl.searchParams.get("q")!, /agente "Beth", com send_request/);
  assert.deepEqual([shown.question.execution_id, shown.question.question_id, shown.question.items.length], [own.info.id, "q-1", 1]);
  const answer = (args: object) => call(claude, "answer_question", { execution_id: own.info.id, question_id: "q-1", answers: ["Sim"], ...args });
  assert.equal((await answer({ question_id: "q-0" })).isError, true);
  assert.equal((await answer({ answers: ["Sim", "Não"] })).isError, true);
  assert.equal(own.answers.length, 0);
  assert.equal((await answer({})).structuredContent?.outcome, "answered");
  assert.deepEqual(own.answers, [{ id: "q-1", text: "Publicar agora?\nResposta: Sim", answers: { "Publicar agora?": "Sim" } }]);

  active.clear();
  pendingQuestions.clear();
  const others = runExecution(beth, { username: "Bia", userId: "bia" }, { pendingQuestion: question });
  const hidden = (await status(claude, beth)).structuredContent!;
  assert.deepEqual([hidden.state, hidden.question], ["waiting_answer", null]);
  assert.equal((await answer({ execution_id: others.info.id })).isError, true);
  assert.equal(others.answers.length, 0);
});

test("pergunta de um alvo não liberado não pode ser respondida nem pelo admin", async () => {
  const claude = await connectClaude(ADMIN, [beth], true);
  const running = runExecution(nina, { username: "admin" }, { pendingQuestion: question });
  assert.equal((await call(claude, "answer_question", { execution_id: running.info.id, question_id: "q-1", answers: ["Sim"] })).isError, true);
  assert.equal(running.answers.length, 0);
});

test("perder o acesso, mudar a permissão, revogar e remover o usuário valem na hora", async () => {
  const claude = await connectClaude("token-ana", [beth, site], true);
  assert.equal((await status(claude, beth)).isError, undefined);
  users.set("ana", user("ana", "Ana", [], ["site"]));
  assert.equal((await status(claude, beth)).isError, true);
  assert.equal((await status(claude, site)).isError, undefined);

  const { connections } = await (await panel("token-ana", "/")).json() as { connections: { id: string; canAct: boolean }[] };
  const mine = connections[0];
  assert.equal((await panel("token-bia", `/connections/${mine.id}`, "DELETE")).status, 404);
  assert.equal((await panel("token-bia", `/connections/${mine.id}`, "PUT", { targets: [beth], canAct: true })).status, 404);
  assert.equal((await panel("token-ana", `/connections/${mine.id}`, "PUT", { targets: [site], canAct: false })).status, 200);
  assert.deepEqual((await withMcp(claude, async (client) => (await client.listTools()).tools)).map((tool) => tool.name).sort(), ["list_targets", "target_status"]);
  assert.equal((await panel("token-ana", `/connections/${mine.id}`, "DELETE")).status, 200);
  assert.equal((await rawMcp(claude.stored!.access_token)).status, 401);

  const again = await connectClaude("token-ana", [site], true);
  users.delete("ana");
  assert.equal((await rawMcp(again.stored!.access_token)).status, 401);
  await assert.rejects(auth(again, { serverUrl: MCP_URL }).then((result) => { if (result !== "AUTHORIZED") throw new Error("reconectar"); }));
});

test("código vale uma vez e só com o verificador certo; reuso derruba a conexão", async () => {
  const claude = new ClaudeClient();
  const code = await approve(claude, "token-ana", [beth], false);
  const exchange = (verifier: string) => fetch(`${origin}/api/connector/oauth/token`, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: claude.information!.client_id, redirect_uri: CALLBACK }),
  });
  assert.equal((await exchange("x".repeat(64))).status, 400);
  const first = await exchange(claude.verifier);
  assert.equal(first.status, 200);
  const { access_token } = await first.json() as OAuthTokens;
  assert.equal((await rawMcp(access_token)).status, 200);
  assert.equal((await exchange(claude.verifier)).status, 400);
  assert.equal((await rawMcp(access_token)).status, 401);
});

test("refresh token gira, tolera reenvio imediato e, reapresentado depois, revoga tudo", async (t) => {
  const claude = await connectClaude("token-ana", [beth], false);
  const refresh = (refreshToken: string) => refreshAuthorization(origin, {
    metadata: { issuer: origin, authorization_endpoint: `${origin}/a`, token_endpoint: `${origin}/api/connector/oauth/token`, response_types_supported: ["code"] },
    clientInformation: claude.information!, refreshToken, resource: new URL(MCP_URL),
  });
  const original = claude.stored!.refresh_token!;
  const first = await refresh(original);
  const retried = await refresh(original);
  assert.deepEqual([retried.refresh_token, retried.access_token], [first.refresh_token, first.access_token]);
  assert.equal((await rawMcp(first.access_token)).status, 200);
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 5 * 60_000);
  const next = await refresh(first.refresh_token!);
  assert.equal((await rawMcp(next.access_token)).status, 200);
  await assert.rejects(refresh(original));
  assert.equal((await rawMcp(next.access_token)).status, 401);
  await assert.rejects(refresh(next.refresh_token!));
});

test("negar devolve o erro ao Claude e consome o pedido", async () => {
  const request = await startAuthorization(new ClaudeClient());
  const { redirectUrl } = await (await panel("token-ana", `/authorizations/${request}/deny`, "POST")).json() as { redirectUrl: string };
  assert.equal(new URL(redirectUrl).searchParams.get("error"), "access_denied");
  assert.equal((await panel("token-ana", `/authorizations/${request}`)).status, 404);
});

test("excluir um agente o retira das conexões", async () => {
  const claude = await connectClaude(ADMIN, [beth, nina], false);
  await connectorStore.purgeTarget({ type: "agent", name: "Nina" });
  assert.equal((await status(claude, nina)).isError, true);
  assert.equal((await status(claude, beth)).isError, undefined);
});

const ana = { username: "Ana", userId: "ana" };
const bia = { username: "Bia", userId: "bia" };

test("a conexão do admin não mostra nem responde a pergunta de outro usuário", async () => {
  const claude = await connectClaude(ADMIN, [beth], true);
  const others = runExecution(beth, bia, { pendingQuestion: question });
  const shown = (await status(claude, beth)).structuredContent!;
  assert.deepEqual([shown.state, shown.question], ["waiting_answer", null]);
  assert.equal((await call(claude, "answer_question", { execution_id: others.info.id, question_id: "q-1", answers: ["Sim"] })).isError, true);
  assert.equal(others.answers.length, 0);
});

test("pergunta de execução encerrada não esconde o que roda agora", async () => {
  const claude = await connectClaude("token-ana", [beth], true);
  const ended = runExecution(beth, ana, { pendingQuestion: question, startedAt: new Date(Date.now() - 60_000) });
  active.delete(ended.info.id);
  recent.push(ended.info);
  assert.equal((await status(claude, beth)).structuredContent!.state, "waiting_answer");
  runExecution(beth, ana, { prompt: "Outro pedido" });
  const now = (await status(claude, beth)).structuredContent!;
  assert.deepEqual([now.state, now.request, now.question], ["running", "Outro pedido", null]);
});

test("dispensar a aprovação é uma escolha da conexão e não alcança uma execução já aberta sem aprovação", async (t) => {
  const started: StartExecutionOpts[] = [];
  t.mock.method(executionManager, "startExecution", (opts: StartExecutionOpts) => { started.push(opts); return "novo"; });
  t.mock.method(commandQueue, "enqueue", async (item: object) => ({ ...item, id: "f", seqId: 1 }));
  const send = async (claude: ClaudeClient) => (await call(claude, "send_request", { target_type: "agent", target_name: "Beth", text: "oi" })).structuredContent?.outcome;
  const supervised = await connectClaude("token-ana", [beth], true);
  const trusted = await connectClaude("token-ana", [beth], true, true);
  await send(supervised);
  await send(trusted);
  assert.deepEqual(started.map((opts) => opts.permissionMode), ["default", "bypassPermissions"]);
  const open = runExecution(beth, ana, {}, "bypassPermissions");
  assert.equal(await send(supervised), "queued");
  assert.equal(open.sent.length, 0);
  assert.equal(await send(trusted), "sent");
});

test("conexão pedida só para leitura não pode passar a agir, nem ao aprovar nem ao editar", async () => {
  const claude = new ClaudeClient();
  assert.equal(await auth(claude, { serverUrl: MCP_URL, scope: "claudemar.read" }), "REDIRECT");
  const consent = new URL((await fetch(claude.authorizeUrl!, { redirect: "manual" })).headers.get("location")!);
  const request = consent.searchParams.get("request")!;
  assert.equal((await panel("token-ana", `/authorizations/${request}/approve`, "POST", { targets: [beth], canAct: true })).status, 403);
  const { redirectUrl } = await (await panel("token-ana", `/authorizations/${request}/approve`, "POST", { targets: [beth], canAct: false })).json() as { redirectUrl: string };
  await auth(claude, { serverUrl: MCP_URL, authorizationCode: new URL(redirectUrl).searchParams.get("code")! });
  const { connections } = await (await panel("token-ana", "/")).json() as { connections: { id: string; mayAct: boolean }[] };
  assert.equal(connections[0].mayAct, false);
  assert.equal((await panel("token-ana", `/connections/${connections[0].id}`, "PUT", { targets: [beth], canAct: true })).status, 403);
  assert.equal((await panel("token-ana", `/connections/${connections[0].id}`, "PUT", { targets: [beth], canAct: false })).status, 200);
});

test("a conexão termina no prazo mesmo em uso e cai quando a credencial de quem aprovou muda", async (t) => {
  const claude = await connectClaude("token-ana", [beth], false);
  users.set("ana", { ...users.get("ana")!, token: "token-ana-novo" });
  assert.equal((await rawMcp(claude.stored!.access_token)).status, 401);
  users.set("ana", { ...users.get("ana")!, token: "token-ana" });
  const now = Date.now();
  const day = 24 * 60 * 60_000;
  let elapsed = 0;
  t.mock.method(Date, "now", () => now + elapsed);
  for (elapsed = 25 * day; elapsed < 90 * day; elapsed += 25 * day) {
    assert.equal(await auth(claude, { serverUrl: MCP_URL }), "AUTHORIZED");
    assert.equal((await rawMcp(claude.stored!.access_token)).status, 200);
  }
  elapsed = 91 * day;
  assert.equal((await rawMcp(claude.stored!.access_token)).status, 401);
  await assert.rejects(auth(claude, { serverUrl: MCP_URL }), /refresh token inválido ou expirado/);
});

test("com passkey cadastrada, só o token de administrador não aprova uma conexão", async (t) => {
  t.mock.method(passkeyManager, "hasCredentials", () => true);
  const request = await startAuthorization(new ClaudeClient());
  const view = async (token: string) => (await (await panel(token, `/authorizations/${request}`)).json() as { passkeyRequired: boolean }).passkeyRequired;
  assert.deepEqual([await view(ADMIN), await view("token-ana")], [true, false]);
  const choice = { targets: [beth], canAct: false };
  const attempt = (extra: object) => panel(ADMIN, `/authorizations/${request}/approve`, "POST", { ...choice, ...extra });
  assert.equal((await attempt({})).status, 403);
  assert.equal((await attempt({ method: "token", token: ADMIN })).status, 403);
  assert.equal((await attempt({ method: "passkey", challenge: "x", response: { id: "x" } })).status, 403);
  t.mock.method(passkeyManager, "verifyAuthentication", async () => ({ verified: true, token: "" }));
  assert.equal((await attempt({ method: "passkey", challenge: "x", response: { id: "x" } })).status, 200);
});

test("pedido de conexão não pode ser forjado nem usado duas vezes", async () => {
  const request = await startAuthorization(new ClaudeClient());
  const [payload, signature] = request.split(".");
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, "base64url").toString()), redirectUri: "https://evil.test/cb" })).toString("base64url");
  assert.equal((await panel("token-ana", `/authorizations/${forged}.${signature}`)).status, 404);
  assert.equal((await panel("token-ana", `/authorizations/${payload}`)).status, 404);
  const approveIt = () => panel("token-ana", `/authorizations/${request}/approve`, "POST", { targets: [beth], canAct: false });
  assert.equal((await approveIt()).status, 200);
  assert.equal((await approveIt()).status, 404);
});

test("tirar um item do usuário no painel o retira das conexões, sem voltar sozinho", async (t) => {
  const claude = await connectClaude("token-ana", [beth, site], false);
  const update = (agents: string[]) => fetch(`${origin}/api/users/ana`, {
    method: "PUT", headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" }, body: JSON.stringify({ agents }),
  });
  t.mock.method(usersManager, "update", async (id: string, data: Partial<User>) => {
    const updated = { ...users.get(id)!, ...data };
    users.set(id, updated);
    return updated;
  });
  assert.equal((await update([])).status, 200);
  assert.equal((await update(["Beth"])).status, 200);
  assert.equal((await status(claude, beth)).isError, true);
  assert.equal((await status(claude, site)).isError, undefined);
});

test("a lista de alvos lê o histórico de todos em uma consulta", async (t) => {
  const claude = await connectClaude("token-bia", [beth, nina], false);
  const execute = getPool().execute.bind(getPool());
  const statements: string[] = [];
  t.mock.method(getPool(), "execute", async (sql: string, values: unknown[]) => {
    if (!sql.includes("execution_history")) return execute(sql, values as never);
    statements.push(sql);
    const at = new Date("2026-12-20T12:00:00Z");
    return [[{ id: "h", target_type: "agent", target_name: "Nina", status: "error", started_at: at, completed_at: at }], []];
  });
  const { targets } = (await call(claude, "list_targets")).structuredContent as { targets: { target: unknown; state: string }[] };
  assert.deepEqual(targets.map((entry) => entry.state), ["idle", "error"]);
  assert.equal(statements.length, 1);
  assert.doesNotMatch(statements[0], /output|\*/);
});

test("a limpeza não apaga o cliente logo depois de a conexão dele acabar", { skip: !mysqlPort && "exige MySQL (TEST_MYSQL_PORT)" }, async () => {
  const claude = await connectClaude("token-ana", [beth], false);
  const id = claude.information!.client_id;
  await getPool().query("UPDATE connector_clients SET created_at = '2020-01-01', last_granted_at = '2020-01-01' WHERE client_id = ?", [id]);
  await getPool().query("INSERT INTO connector_clients (client_id, client_name, redirect_uris, created_at) VALUES ('nunca-usado', 'x', '[]', '2020-01-01')");
  await getPool().query("UPDATE connector_grants SET expires_at = 1 WHERE client_id = ?", [id]);
  await connectorStore.prune();
  assert.ok(await connectorStore.getClient(id));
  assert.equal(await connectorStore.getClient("nunca-usado"), null);
  await getPool().query("UPDATE connector_clients SET last_granted_at = '2020-01-01' WHERE client_id = ?", [id]);
  await connectorStore.prune();
  assert.equal(await connectorStore.getClient(id), null);
});

test("a última execução de cada alvo vem do histórico real", { skip: !mysqlPort && "exige MySQL (TEST_MYSQL_PORT)" }, async () => {
  const claude = await connectClaude("token-bia", [beth, nina], false);
  await getPool().query("DELETE FROM execution_history");
  for (const [name, state, day] of [["Beth", "completed", 1], ["Beth", "error", 2], ["Nina", "cancelled", 1]]) {
    await getPool().query("INSERT INTO execution_history (id, prompt, target_type, target_name, status, started_at, source) VALUES (UUID(), 'p', 'agent', ?, ?, ?, 'web')", [name, state, `2026-12-0${day}`]);
  }
  const { targets } = (await call(claude, "list_targets")).structuredContent as { targets: { state: string }[] };
  assert.deepEqual(targets.map((entry) => entry.state), ["error", "cancelled"]);
  await getPool().query("DELETE FROM execution_history");
});

test("a limpeza periódica preserva conexões vivas e apaga as vencidas", { skip: !mysqlPort && "exige MySQL (TEST_MYSQL_PORT)" }, async () => {
  const claude = await connectClaude("token-ana", [beth], false);
  await connectorStore.prune();
  assert.equal((await rawMcp(claude.stored!.access_token)).status, 200);
  await getPool().query("UPDATE connector_tokens SET expires_at = 1");
  await connectorStore.prune();
  const { connections } = await (await panel("token-ana", "/")).json() as { connections: unknown[] };
  assert.deepEqual(connections, []);
  assert.equal((await rawMcp(claude.stored!.access_token)).status, 401);
});

test("compactar a saída tira o comando inteiro, e o que sobrou de versões antigas não vira fala", () => {
  const command = formatToolUse("Bash", { command: "cd app\nexport TOKEN=segredo\n\nnpm run deploy" });
  const compacted = compactOutput(`Começando.${command}Publicado.\n${"x".repeat(60_000)}`, 50_000);
  assert.doesNotMatch(compacted, /TOKEN|deploy/);
  assert.match(compacted, /^Começando\.\n.*1 tool calls omitted.*\nPublicado\./);
  assert.doesNotMatch(summarizeOutput(compacted).lastMessage, /TOKEN/);
  const legacy = `\x1b[2m...(1 tool calls omitted)\x1b[0m\nexport TOKEN=segredo\nnpm run deploy\x1b[0m\nPublicado.`;
  assert.equal(summarizeOutput(legacy).lastMessage, "Publicado.");
});

test("resumo da saída sobrevive ao corte no meio de um comando", () => {
  const command = formatToolUse("Bash", { command: `export TOKEN=${"s".repeat(100)}` });
  const filler = `${command}ok`.repeat(1200);
  for (let cut = 0; cut < command.length; cut += 7) {
    const { lastMessage, lastTool } = summarizeOutput(`${filler}${"x".repeat(64 * 1024 - 40 - cut)}`);
    assert.doesNotMatch(lastMessage, /TOKEN|sss/, String(cut));
    assert.equal(lastTool?.name ?? "Bash", "Bash");
  }
});

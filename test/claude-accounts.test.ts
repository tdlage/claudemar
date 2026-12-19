import { strict as assert } from "node:assert";
import { test } from "node:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

process.env.TELEGRAM_BOT_TOKEN ??= "test-token";
process.env.ALLOWED_CHAT_ID ??= "1";
process.env.CLAUDEMAR_DATA ??= mkdtempSync(resolve(tmpdir(), "claudemar-test-"));
process.env.CLAUDE_CONFIG_DIR = mkdtempSync(resolve(tmpdir(), "claude-default-"));
delete process.env.ANTHROPIC_API_KEY;
delete process.env.ANTHROPIC_AUTH_TOKEN;
delete process.env.CLAUDE_CODE_OAUTH_TOKEN;

const { ClaudeAccounts, ClaudeAccountUnavailableError } = await import("../src/claude/accounts.js");
const { prepareAccountConfigDir } = await import("../src/claude/config-dir.js");
const { isTokenExpiring, refreshStoredOAuth } = await import("../src/claude/oauth-login.js");
const { buildOptions } = await import("../src/claude/options.js");
const { defaultLlmProfiles } = await import("../src/providers/llm.js");

const profile = defaultLlmProfiles()[0];
const HOUR = 60 * 60 * 1000;

function writeLogin(configDir: string, expiresAt = Date.now() + HOUR, refreshToken: string | null = "refresh"): void {
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, ".credentials.json"), JSON.stringify({
    claudeAiOauth: { accessToken: `access-${configDir}`, refreshToken, expiresAt, scopes: ["user:inference"] },
  }));
}

interface StoredAccount {
  id: string;
  mode?: "pool" | "dedicated";
  ownerUserId?: string;
  targets?: { type: "project" | "agent"; name: string }[];
  connected?: boolean;
}

function workspace(accounts: StoredAccount[]) {
  const root = mkdtempSync(resolve(tmpdir(), "claude-accounts-"));
  const file = join(root, "claude-accounts.json");
  const accountsRoot = join(root, "accounts");
  writeFileSync(file, JSON.stringify({
    accounts: accounts.map((a) => ({ id: a.id, label: `Conta ${a.id}`, mode: a.mode ?? "pool", targets: a.targets ?? [], ownerUserId: a.ownerUserId })),
  }));
  for (const account of accounts) {
    if (account.connected !== false) writeLogin(join(accountsRoot, account.id));
  }
  return { file, accountsRoot, store: new ClaudeAccounts(file, accountsRoot) };
}

test("o login já existente no diretório padrão vira a conta principal do pool", () => {
  writeLogin(process.env.CLAUDE_CONFIG_DIR!);
  const root = mkdtempSync(resolve(tmpdir(), "claude-accounts-"));
  const file = join(root, "claude-accounts.json");
  const store = new ClaudeAccounts(file, join(root, "accounts"));
  const [account] = store.list();
  assert.equal(store.list().length, 1);
  assert.equal(account.usesDefaultDir, true);
  assert.equal(account.mode, "pool");
  assert.equal(store.prepareConfigDir(account), null, "a conta do diretório padrão não define CLAUDE_CONFIG_DIR");
  assert.equal(JSON.parse(readFileSync(file, "utf-8")).accounts[0].id, account.id);
});

test("conta dedicada atende só os seus alvos e o resto do sistema usa o pool", () => {
  const { store } = workspace([
    { id: "pool-a" },
    { id: "dedicada", mode: "dedicated", targets: [{ type: "project", name: "loja" }, { type: "agent", name: "vendas" }] },
  ]);
  assert.equal(store.resolveForSession({ type: "project", name: "loja" }, { profile })?.id, "dedicada");
  assert.equal(store.resolveForSession({ type: "agent", name: "vendas" }, { profile })?.id, "dedicada");
  assert.equal(store.resolveForSession({ type: "project", name: "outro" }, { profile })?.id, "pool-a");
  assert.equal(store.resolveForSession({ type: "orchestrator", name: "orchestrator" }, { profile })?.id, "pool-a");
  assert.equal(store.resolveForSession(null, { profile })?.id, "pool-a");
});

test("alvo com conta dedicada desconectada nunca recorre ao pool", () => {
  const { store } = workspace([
    { id: "pool-a" },
    { id: "dedicada", mode: "dedicated", targets: [{ type: "agent", name: "vendas" }], connected: false },
  ]);
  assert.throws(
    () => store.resolveForSession({ type: "agent", name: "vendas" }, { profile }),
    (err: unknown) => err instanceof ClaudeAccountUnavailableError && /dedicada a este agente/.test(err.message),
  );
});

test("sem conta no pool, quem depende dele recebe um erro claro", () => {
  const { store } = workspace([{ id: "dedicada", mode: "dedicated", targets: [{ type: "project", name: "loja" }] }]);
  assert.equal(store.resolveForSession({ type: "project", name: "loja" }, { profile })?.id, "dedicada");
  assert.throws(
    () => store.resolveForSession({ type: "project", name: "outro" }, { profile }),
    (err: unknown) => err instanceof ClaudeAccountUnavailableError && /pool compartilhado/.test(err.message),
  );
});

test("o pool mantém a conta da sessão viva, mas troca quando ela atinge o limite", () => {
  const { store } = workspace([{ id: "a" }, { id: "b" }]);
  const target = { type: "project", name: "loja" };
  assert.equal(store.resolveForSession(target, { profile, preferredId: "b" })?.id, "b");
  store.recordRateLimit("b", { status: "rejected", resetsAt: Math.floor((Date.now() + HOUR) / 1000) });
  assert.equal(store.resolveForSession(target, { profile, preferredId: "b" })?.id, "a");
  assert.equal(store.hasOpenPoolAccount(["a"]), false);
  assert.equal(store.hasOpenPoolAccount([]), true);
  store.recordRateLimit("b", { status: "allowed" });
  assert.equal(store.hasOpenPoolAccount(["a"]), true);
});

test("com todas as contas do pool no limite, tenta a que libera primeiro", () => {
  const { store } = workspace([{ id: "a" }, { id: "b" }]);
  store.recordRateLimit("a", { status: "rejected", resetsAt: Math.floor((Date.now() + 3 * HOUR) / 1000) });
  store.recordRateLimit("b", { status: "rejected", resetsAt: Math.floor((Date.now() + HOUR) / 1000) });
  assert.equal(store.resolveForSession(null, { profile })?.id, "b");
});

test("o pool reparte as execuções simultâneas entre as contas", () => {
  const { store } = workspace([{ id: "a" }, { id: "b" }]);
  const first = store.resolveForSession(null, { profile })!;
  store.beginUse(first.id);
  const second = store.resolveForSession(null, { profile })!;
  assert.notEqual(second.id, first.id);
  store.endUse(first.id);
});

test("a falha de failover exclui contas já tentadas", () => {
  const { store } = workspace([{ id: "a" }, { id: "b" }]);
  assert.equal(store.resolveForSession(null, { profile, exclude: ["a"] })?.id, "b");
  assert.equal(store.isPoolAccount("a"), true);
});

test("dedicar um alvo a outra conta o tira da anterior, que continua dedicada", () => {
  const { store, file } = workspace([{ id: "a" }, { id: "b" }]);
  store.update("a", { mode: "dedicated", targets: [{ type: "project", name: "loja" }] });
  store.update("b", { mode: "dedicated", targets: [{ type: "project", name: "loja" }, { type: "agent", name: "vendas" }] });
  assert.deepEqual(store.get("a")?.targets, []);
  assert.equal(store.get("a")?.mode, "dedicated");
  assert.deepEqual(store.get("b")?.targets, [{ type: "project", name: "loja" }, { type: "agent", name: "vendas" }]);
  assert.throws(() => store.resolveForSession({ type: "project", name: "outro" }, { profile }), ClaudeAccountUnavailableError);

  store.update("b", { mode: "pool" });
  assert.deepEqual(store.get("b")?.targets, []);
  assert.equal(new ClaudeAccounts(file, join(file, "..", "accounts")).get("b")?.mode, "pool");
});

test("apagar um projeto ou agente o remove das contas dedicadas", () => {
  const { store } = workspace([{ id: "d", mode: "dedicated", targets: [{ type: "project", name: "loja" }, { type: "agent", name: "vendas" }] }]);
  store.removeTarget("project", "loja");
  assert.deepEqual(store.get("d")?.targets, [{ type: "agent", name: "vendas" }]);
});

test("o mesmo alvo nunca fica em duas contas dedicadas, mesmo com arquivo editado à mão", () => {
  const { store } = workspace([
    { id: "a", mode: "dedicated", targets: [{ type: "project", name: "loja" }] },
    { id: "b", mode: "dedicated", targets: [{ type: "project", name: "loja" }] },
  ]);
  assert.deepEqual(store.get("b")?.targets, []);
  assert.equal(store.dedicatedTo("project", "loja")?.id, "a");
});

test("sem nenhuma conta, uma credencial de ambiente mantém o comportamento anterior", () => {
  const { store } = workspace([]);
  assert.throws(() => store.resolveForSession(null, { profile }), ClaudeAccountUnavailableError);
  process.env.ANTHROPIC_API_KEY = "sk-test";
  try {
    assert.equal(store.resolveForSession(null, { profile }), null);
  } finally {
    delete process.env.ANTHROPIC_API_KEY;
  }
});

test("arquivo de contas inválido não é sobrescrito e bloqueia o uso com o motivo", () => {
  const root = mkdtempSync(resolve(tmpdir(), "claude-accounts-"));
  const file = join(root, "claude-accounts.json");
  writeFileSync(file, "{ quebrado");
  const store = new ClaudeAccounts(file, join(root, "accounts"));
  assert.match(store.getLoadError() ?? "", /inválido/);
  assert.throws(() => store.resolveForSession(null, { profile }), ClaudeAccountUnavailableError);
  assert.equal(readFileSync(file, "utf-8"), "{ quebrado");
});

test("o diretório da conta compartilha histórico e extensões com o diretório padrão", () => {
  const sharedRoot = process.env.CLAUDE_CONFIG_DIR!;
  mkdirSync(join(sharedRoot, "skills"), { recursive: true });
  const configDir = join(mkdtempSync(resolve(tmpdir(), "claude-account-")), "conta");
  mkdirSync(join(configDir, "plans"), { recursive: true });
  mkdirSync(join(configDir, "file-history"), { recursive: true });
  writeFileSync(join(configDir, "file-history", "local.txt"), "conteúdo próprio");

  prepareAccountConfigDir(configDir);
  prepareAccountConfigDir(configDir);

  for (const name of ["projects", "plans", "tasks", "skills"]) {
    assert.ok(lstatSync(join(configDir, name)).isSymbolicLink(), `${name} deveria apontar para o diretório padrão`);
    assert.equal(readlinkSync(join(configDir, name)), join(sharedRoot, name));
  }
  assert.ok(!lstatSync(join(configDir, "file-history")).isSymbolicLink(), "diretório com conteúdo próprio não é substituído");
  assert.ok(!existsSync(join(configDir, "workflows")), "extensão inexistente no padrão não é criada");
});

test("remover a conta apaga só o diretório dela e nunca o histórico compartilhado", () => {
  const { store, accountsRoot } = workspace([{ id: "a" }, { id: "b" }]);
  const account = store.get("a")!;
  const configDir = store.prepareConfigDir(account)!;
  const transcript = join(process.env.CLAUDE_CONFIG_DIR!, "projects", "sessao.jsonl");
  writeFileSync(transcript, "{}\n");

  store.beginUse("a");
  assert.throws(() => store.remove("a"), /em uso/);
  store.endUse("a");
  store.remove("a");

  assert.equal(existsSync(configDir), false);
  assert.equal(existsSync(join(accountsRoot, "b")), true);
  assert.equal(readFileSync(transcript, "utf-8"), "{}\n");
  assert.equal(store.get("a"), undefined);
});

test("a sessão usa o diretório da conta e ignora credenciais de ambiente", () => {
  const base = {
    profile,
    cwd: process.cwd(),
    target: { targetType: "agent" as const, targetName: "vendas" },
    abortController: new AbortController(),
    canUseTool: async (_tool: string, input: Record<string, unknown>) => ({ behavior: "allow" as const, updatedInput: input }),
  };
  process.env.ANTHROPIC_API_KEY = "sk-test";
  try {
    const own = buildOptions({ ...base, claudeAccount: { configDir: "/srv/contas/b", dedicated: false } });
    assert.equal(own.env?.CLAUDE_CONFIG_DIR, "/srv/contas/b");
    assert.equal(own.env?.ANTHROPIC_API_KEY, undefined);

    const principal = buildOptions({ ...base, claudeAccount: { configDir: null, dedicated: false } });
    assert.equal(principal.env?.CLAUDE_CONFIG_DIR, process.env.CLAUDE_CONFIG_DIR);
    assert.equal(principal.env?.ANTHROPIC_API_KEY, undefined);

    const legacy = buildOptions(base);
    assert.equal(legacy.env?.ANTHROPIC_API_KEY, "sk-test");
  } finally {
    delete process.env.ANTHROPIC_API_KEY;
  }
});

test("token válido não é renovado; a renovação começa 5 minutos antes de expirar", async () => {
  const configDir = mkdtempSync(resolve(tmpdir(), "claude-login-"));
  writeLogin(configDir, Date.now() + HOUR);
  assert.equal(await refreshStoredOAuth(configDir), `access-${configDir}`);
  assert.equal(isTokenExpiring({ accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 4 * 60 * 1000, scopes: [] }), true);
  assert.equal(isTokenExpiring({ accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 6 * 60 * 1000, scopes: [] }), false);
});

test("conta sem refresh token e com token vencido fica indisponível", () => {
  const { store, accountsRoot } = workspace([{ id: "a" }, { id: "b" }]);
  writeLogin(join(accountsRoot, "a"), Date.now() - HOUR, null);
  assert.equal(store.resolveForSession(null, { profile, exclude: [] })?.id, "b");
  assert.equal(store.hasUsableAccount(), true);
});

test("a conta pessoal vale só para o dono e vence a dedicada e o pool", () => {
  const { store } = workspace([
    { id: "pool-a" },
    { id: "dedicada", mode: "dedicated", targets: [{ type: "agent", name: "vendas" }] },
    { id: "da-ana", ownerUserId: "u-ana" },
  ]);
  const vendas = { type: "agent", name: "vendas" };
  assert.equal(store.get("da-ana")?.mode, "personal");
  assert.equal(store.resolveForSession(vendas, { profile, personalOwner: "u-ana" })?.id, "da-ana");
  assert.equal(store.resolveForSession(vendas, { profile, personalOwner: "u-bia" })?.id, "dedicada");
  assert.equal(store.resolveForSession(vendas, { profile })?.id, "dedicada");
  assert.equal(store.resolveForSession({ type: "agent", name: "suporte" }, { profile })?.id, "pool-a");
  assert.equal(store.hasOpenPoolAccount(["pool-a"]), false, "conta pessoal nunca entra no pool");
});

test("conta pessoal desconectada ou no limite não recorre às contas do admin", () => {
  const { store } = workspace([{ id: "pool-a" }, { id: "da-ana", ownerUserId: "u-ana", connected: false }]);
  assert.throws(
    () => store.resolveForSession({ type: "agent", name: "vendas" }, { profile, personalOwner: "u-ana" }),
    (err: unknown) => err instanceof ClaudeAccountUnavailableError && /Sua conta Claude/.test(err.message),
  );

  const limited = workspace([{ id: "pool-a" }, { id: "da-bia", ownerUserId: "u-bia" }]).store;
  limited.recordRateLimit("da-bia", { status: "rejected", resetsAt: Math.floor((Date.now() + HOUR) / 1000) });
  assert.equal(limited.resolveForSession({ type: "agent", name: "vendas" }, { profile, personalOwner: "u-bia" })?.id, "da-bia");
});

test("o admin não coloca conta pessoal no pool nem a dedica a alvos", () => {
  const { store } = workspace([{ id: "da-ana", ownerUserId: "u-ana" }]);
  assert.throws(() => store.update("da-ana", { mode: "pool" }), /conta pessoal/);
  assert.throws(() => store.update("da-ana", { targets: [{ type: "agent", name: "vendas" }] }), /conta pessoal/);
  assert.equal(store.update("da-ana", { label: "Ana (Max)" }).label, "Ana (Max)");
  assert.equal(store.personalOf("u-ana")?.id, "da-ana");
});

test("só contas pessoais cadastradas não bloqueiam a credencial de ambiente do admin", () => {
  const { store } = workspace([{ id: "da-ana", ownerUserId: "u-ana" }]);
  process.env.ANTHROPIC_API_KEY = "sk-test";
  try {
    assert.equal(store.resolveForSession(null, { profile }), null);
    assert.equal(store.resolveForSession({ type: "agent", name: "vendas" }, { profile, personalOwner: "u-ana" })?.id, "da-ana");
  } finally {
    delete process.env.ANTHROPIC_API_KEY;
  }
});

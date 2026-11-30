import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, resolve } from "node:path";

process.env.TELEGRAM_BOT_TOKEN ??= "test-token";
process.env.ALLOWED_CHAT_ID ??= "1";
process.env.CLAUDEMAR_DATA ??= mkdtempSync(resolve(tmpdir(), "claudemar-test-"));

const { OBSCURA_VERSION, obscuraBinDir, obscuraInstaller } = await import("../src/obscura/installer.js");
const { obscuraMcpArgs, obscuraMcpServer, prependObscuraToPath, sessionObscuraAppend } = await import("../src/obscura/session.js");
const { settingsManager } = await import("../src/settings-manager.js");
const { buildCodexEnv } = await import("../src/codex/options.js");
const { defaultLlmProfiles } = await import("../src/providers/llm.js");

const installDir = resolve(process.env.CLAUDEMAR_DATA, "tools", "obscura", OBSCURA_VERSION);

function install(binaries: string[]): void {
  mkdirSync(installDir, { recursive: true });
  for (const name of binaries) writeFileSync(resolve(installDir, name), "");
}

function uninstall(): void {
  rmSync(installDir, { recursive: true, force: true });
}

test("obscuraMcpArgs liga o stealth só quando pedido e repassa cada diretório de fontes", () => {
  assert.deepEqual(obscuraMcpArgs(false, []), ["mcp"]);
  assert.deepEqual(obscuraMcpArgs(true, ["/usr/share/fonts", "/home/x/.fonts"]), [
    "mcp",
    "--stealth",
    "--font-dir",
    "/usr/share/fonts",
    "--font-dir",
    "/home/x/.fonts",
  ]);
});

test("sem instalação completa o navegador não entra na sessão", () => {
  uninstall();
  install(["obscura"]);
  try {
    assert.equal(obscuraBinDir(), null);
    assert.equal(obscuraMcpServer(), null);
    assert.equal(sessionObscuraAppend(), null);
    const env: Record<string, string | undefined> = { PATH: "/usr/bin" };
    prependObscuraToPath(env);
    assert.equal(env.PATH, "/usr/bin");
    assert.equal(obscuraInstaller.status().state === "ready", false);
  } finally {
    uninstall();
  }
});

test("instalado, vira servidor MCP stdio, entra no PATH dos dois runtimes e respeita o stealth", () => {
  install(["obscura", "obscura-worker"]);
  try {
    assert.equal(obscuraBinDir(), installDir);
    assert.equal(obscuraInstaller.status().state, "ready");

    settingsManager.update({ obscuraStealth: false });
    const server = obscuraMcpServer();
    assert.ok(server && server.type === "stdio");
    assert.equal(server.command, resolve(installDir, "obscura"));
    assert.equal(server.args?.[0], "mcp");
    assert.equal(server.args?.includes("--stealth"), false);
    assert.equal(sessionObscuraAppend()?.includes("--stealth"), false);

    settingsManager.update({ obscuraStealth: true });
    const stealthServer = obscuraMcpServer();
    assert.ok(stealthServer && stealthServer.type === "stdio");
    assert.equal(stealthServer.args?.includes("--stealth"), true);
    assert.ok(sessionObscuraAppend()?.includes("--stealth"));

    const env: Record<string, string | undefined> = { PATH: "/usr/bin" };
    prependObscuraToPath(env);
    assert.equal(env.PATH, `${installDir}${delimiter}/usr/bin`);

    const codex = defaultLlmProfiles().find((p) => p.id === "codex");
    assert.ok(codex);
    const codexEnv = buildCodexEnv({ PATH: "/usr/bin" }, { ...codex, extraEnv: "PATH=/opt/bin" });
    assert.equal(codexEnv.PATH, `${installDir}${delimiter}/opt/bin`);
  } finally {
    settingsManager.update({ obscuraStealth: false });
    uninstall();
  }
});

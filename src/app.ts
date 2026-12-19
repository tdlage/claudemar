import { refreshProviderCatalog } from "./provider-catalog.js";
import "./migrate-data.js";
import { existsSync, readdirSync, renameSync } from "node:fs";
import { resolve } from "node:path";
import { config } from "./config.js";
import { bot } from "./bot.js";
import { executionManager, type ExecutionInfo } from "./execution-manager.js";
import { commandQueue } from "./queue.js";
import { runProcessManager } from "./run-process-manager.js";
import { processQueueItem } from "./processor.js";
import { createDashboardServer } from "./server/index.js";
import { stopFileWatcher } from "./server/file-watcher.js";
import { tokenManager } from "./server/token-manager.js";
import { registerApp } from "./service-lifecycle.js";
import { createAlertThrottle } from "./service-signals.js";
import { regenerateOrchestratorAgentsMd } from "./orchestrator-init.js";
import { usersManager } from "./users-manager.js";
import { sessionNamesManager } from "./session-names-manager.js";
import { ensureAllAgentGitRepos, cleanupLegacyMailboxes } from "./agents/manager.js";
import { removeLegacySendEmailScript, ensureCredentialsDir } from "./email-init.js";
import { settingsManager } from "./settings-manager.js";
import { projectSettingsManager } from "./project-settings.js";
import { agentSecretsManager, projectSecretsManager } from "./secrets-manager.js";
import { sweepExpiredPromptAttachments } from "./prompt-attachments.js";
import { runPipelineMigrations } from "./pipeline-migration.js";
import { runDataMigrations } from "./data-migration.js";
import { initPipelineRunner } from "./pipeline-runner.js";
import { initClaudeAccountWatch } from "./claude/account-watch.js";
import { ensureMemoryReady } from "./memory/session-memory.js";
import { brainInit, brainShutdown } from "./brain/index.js";
import { driveStore } from "./google-drive/store.js";
import { driveSync } from "./google-drive/sync.js";
import { integrationStore } from "./integrations/store.js";
import { startIntegrationKeepalive } from "./integrations/service.js";
import { obscuraInstaller } from "./obscura/installer.js";
import { closePool } from "./database.js";

const EXTERNAL_SIGNAL_ALERT_INTERVAL_MS = 10 * 60 * 1000;
const externalSignalAlert = createAlertThrottle(EXTERNAL_SIGNAL_ALERT_INTERVAL_MS);

function migrateClaudeMdToAgentsMd(): void {
  const dirs = [config.orchestratorPath];
  try {
    dirs.push(
      ...readdirSync(config.agentsPath, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => resolve(config.agentsPath, e.name)),
    );
  } catch { }
  for (const dir of dirs) {
    const claudeMd = resolve(dir, "CLAUDE.md");
    const agentsMd = resolve(dir, "AGENTS.md");
    if (existsSync(claudeMd) && !existsSync(agentsMd)) {
      renameSync(claudeMd, agentsMd);
      console.log(`[migrate] Renamed ${claudeMd} -> AGENTS.md`);
    }
  }
}

migrateClaudeMdToAgentsMd();
regenerateOrchestratorAgentsMd();
ensureCredentialsDir();
removeLegacySendEmailScript();
ensureAllAgentGitRepos();
cleanupLegacyMailboxes();
await runPipelineMigrations().catch((err) => {
  console.error("[pipeline] Migration failed (MySQL may not be configured):", err.message);
});
await runDataMigrations().catch((err) => {
  console.error("[data-migration] Migration failed:", err.message);
});
await refreshProviderCatalog();
setInterval(() => { void refreshProviderCatalog().catch(() => {}); }, 60_000).unref();
await usersManager.initialize();
await driveStore.initialize()
  .then(() => driveSync.start())
  .catch((err) => console.error("[google-drive] Initialization failed:", err instanceof Error ? err.message : String(err)));
await integrationStore.initialize()
  .then(() => startIntegrationKeepalive())
  .catch((err) => console.error("[integrations] Initialization failed:", err instanceof Error ? err.message : String(err)));
await sessionNamesManager.initialize();
await commandQueue.initialize();
await runProcessManager.initialize();
await executionManager.loadRecent();
initClaudeAccountWatch();
await initPipelineRunner().catch((err) => {
  console.error("[pipeline] Runner init failed:", err instanceof Error ? err.message : String(err));
});
await agentSecretsManager.syncAllToFiles();
await projectSecretsManager.syncAllToFiles();
const sweepPromptAttachments = () => sweepExpiredPromptAttachments()
  .then((removed) => { if (removed > 0) console.log(`[attachments] ${removed} anexo(s) expirado(s) removido(s)`); })
  .catch((err) => console.error("[attachments] limpeza falhou:", err instanceof Error ? err.message : String(err)));
void sweepPromptAttachments();
setInterval(() => { void sweepPromptAttachments(); }, 6 * 60 * 60 * 1000).unref();
await ensureMemoryReady().catch((err) => {
  console.error("[memory] Initialization failed:", err instanceof Error ? err.message : String(err));
});
void brainInit().catch((err) => {
  console.error("[brain] Initialization failed:", err instanceof Error ? err.message : String(err));
});
obscuraInstaller.on("installed", () => executionManager.invalidateLlmSessions());
void obscuraInstaller.ensureInstalled();
let shuttingDown = false;

async function drainQueue(_id: string, info: ExecutionInfo) {
  if (shuttingDown) return;
  try {
    // Restart pendente: a fila fica retida (persistida) até o serviço voltar.
    if (executionManager.isDraining()) return;
    const key = commandQueue.targetKey(info.targetType, info.targetName);
    if (executionManager.isTargetActive(info.targetType, info.targetName)) return;
    const next = await commandQueue.dequeue(key);
    if (!next) return;
    commandQueue.emit("queue:processing", next);
    processQueueItem(next);
  } catch (err) {
    console.error("[drainQueue] Failed:", err);
  }
}

executionManager.on("complete", drainQueue);
executionManager.on("error", drainQueue);
executionManager.on("cancel", drainQueue);

function uploadDriveChanges(_id: string, info: ExecutionInfo) {
  if (info.targetType === "agent" || info.targetType === "project") driveSync.afterRun({ type: info.targetType, name: info.targetName });
}

executionManager.on("complete", uploadDriveChanges);
executionManager.on("error", uploadDriveChanges);
executionManager.on("cancel", uploadDriveChanges);

const httpServer = createDashboardServer();

httpServer.listen(config.dashboardPort, "0.0.0.0", () => {
  console.log(`Dashboard running on http://0.0.0.0:${config.dashboardPort} (use /token in Telegram)`);
});

console.log("Claudemar starting...");
bot.start().catch((err) => {
  console.error("Telegram bot failed to start:", err.message);
  console.error("Dashboard is still running. Fix TELEGRAM_BOT_TOKEN in .env and restart.");
});

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log("Shutting down...");
  executionManager.beginDrain();
  bot.stop();
  tokenManager.stop();
  driveSync.stop();
  stopFileWatcher();

  // Nunca encerrar com prompts em execução: o systemd (KillMode=mixed) só sinaliza o
  // processo principal, então as sessões SDK continuam vivas enquanto aguardamos aqui.
  while (executionManager.getActiveExecutions().length > 0) {
    console.log(`[shutdown] ${executionManager.getActiveExecutions().length} execução(ões) ativa(s) — aguardando concluir...`);
    await new Promise((r) => setTimeout(r, 5000));
  }

  runProcessManager.flush();
  settingsManager.flush();
  projectSettingsManager.flush();
  await brainShutdown().catch(() => {});
  closePool().catch(() => {});
  httpServer.close(() => {
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 5000);
}

// Guards globais: uma única execução com erro (ex.: rejeição assíncrona no SDK ao retomar uma
// sessão) NUNCA deve derrubar o processo inteiro e matar todas as execuções em andamento. Loga o
// erro (com stack) e mantém o serviço vivo, em vez de deixar o systemd reiniciar tudo.
process.on("unhandledRejection", (reason) => {
  console.error("[fatal] Unhandled promise rejection — serviço mantido vivo:", reason instanceof Error ? (reason.stack ?? reason.message) : reason);
});

process.on("uncaughtException", (err) => {
  console.error("[fatal] Uncaught exception — serviço mantido vivo:", err instanceof Error ? (err.stack ?? err.message) : err);
});

function reportExternalSignal(signal: NodeJS.Signals, unit: string, count: number): void {
  const active = executionManager.getActiveExecutions()
    .map((info) => `${info.targetType}:${info.targetName}${info.username ? ` (${info.username})` : ""}`);
  const activeSummary = active.length > 0 ? `Execuções ativas: ${active.join(", ")}.` : "Nenhuma execução ativa.";
  const repeated = count > 1 ? ` (${count}x)` : "";
  console.warn(`[signal] ${signal}${repeated} ignorado: o systemd não está parando ${unit}, então o sinal veio de outro processo do servidor. ${activeSummary}`);

  const alert = externalSignalAlert();
  if (!alert) return;
  const suppressed = alert.suppressed > 0 ? `\n(+${alert.suppressed} aviso(s) de sinal ignorado desde o último)` : "";
  bot.api.sendMessage(
    config.allowedChatId,
    `⚠️ ${signal} externo ignorado. O systemd não pediu a parada do Claudemar, então o sinal veio de outro processo do servidor — em geral um pkill/kill disparado por uma sessão.\n${activeSummary}${suppressed}`,
  ).catch(() => {});
}

registerApp({
  shutdown: () => {
    void shutdown();
  },
  reportExternalSignal,
});

import { Router } from "express";
import { claudeAccounts, sanitizeTargets, type ClaudeAccount, type ClaudeAccountMode } from "../../claude/accounts.js";
import { cancelClaudeLogin, completeClaudeLogin, startClaudeLogin } from "../../claude/oauth-login.js";
import { executionManager } from "../../execution-manager.js";
import { listAgents } from "../../agents/manager.js";
import { listProjects } from "../../session.js";
import { usersManager } from "../../users-manager.js";

export const claudeAccountsRouter = Router();

const MODES: readonly string[] = ["pool", "dedicated"];

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function ownerName(account: ClaudeAccount): string | null {
  if (!account.ownerUserId) return null;
  return usersManager.get(account.ownerUserId)?.name ?? "(usuário removido)";
}

function accountView(account: ClaudeAccount) {
  return { ...account, ownerName: ownerName(account), ...claudeAccounts.statusOf(account.id) };
}

claudeAccountsRouter.get("/", (_req, res) => {
  res.json({ accounts: claudeAccounts.list().map(accountView), loadError: claudeAccounts.getLoadError() });
});

claudeAccountsRouter.get("/targets", (_req, res) => {
  res.json({ projects: listProjects().sort(), agents: listAgents().sort() });
});

claudeAccountsRouter.get("/usage", async (req, res) => {
  await claudeAccounts.refreshAllUsage(req.query.force === "1");
  res.json({
    accounts: claudeAccounts.list().map((account) => {
      const status = claudeAccounts.statusOf(account.id);
      return {
        id: account.id,
        label: account.label,
        email: account.email,
        mode: account.mode,
        ownerName: ownerName(account),
        targetCount: account.targets.length,
        ...claudeAccounts.usageOf(account.id),
        limitedUntil: status.limitedUntil,
        authError: status.authError,
      };
    }),
    loadError: claudeAccounts.getLoadError(),
  });
});

claudeAccountsRouter.post("/login", (req, res) => {
  const accountId = typeof req.body?.accountId === "string" ? req.body.accountId : null;
  const account = accountId ? claudeAccounts.get(accountId) : null;
  if (accountId && !account) {
    res.status(404).json({ error: "Conta Claude não encontrada." });
    return;
  }
  if (account?.mode === "personal") {
    res.status(400).json({ error: "A conta pessoal de um usuário só pode ser reconectada por ele." });
    return;
  }
  res.json(startClaudeLogin({ accountId, ownerUserId: null }));
});

claudeAccountsRouter.post("/login/complete", async (req, res) => {
  const loginId = typeof req.body?.loginId === "string" ? req.body.loginId : "";
  const code = typeof req.body?.code === "string" ? req.body.code : "";
  try {
    const { grant, request } = await completeClaudeLogin(loginId, code, null);
    const { account, existing } = await claudeAccounts.completeLogin(grant, request);
    res.json({ account: accountView(account), existing });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

claudeAccountsRouter.post("/login/cancel", (req, res) => {
  if (typeof req.body?.loginId === "string") cancelClaudeLogin(req.body.loginId, null);
  res.json({ ok: true });
});

claudeAccountsRouter.patch("/:id", (req, res) => {
  const id = String(req.params.id);
  if (!claudeAccounts.get(id)) {
    res.status(404).json({ error: "Conta Claude não encontrada." });
    return;
  }
  const { label, mode, targets } = (req.body ?? {}) as { label?: unknown; mode?: unknown; targets?: unknown };
  if (label !== undefined && typeof label !== "string") {
    res.status(400).json({ error: "Nome inválido." });
    return;
  }
  if (mode !== undefined && (typeof mode !== "string" || !MODES.includes(mode))) {
    res.status(400).json({ error: "Uso inválido: escolha pool ou dedicada." });
    return;
  }
  if (targets !== undefined && !Array.isArray(targets)) {
    res.status(400).json({ error: "Lista de projetos/agentes inválida." });
    return;
  }
  const requested = targets === undefined ? undefined : sanitizeTargets(targets);
  if (requested) {
    const projects = new Set(listProjects());
    const agents = new Set(listAgents());
    const missing = requested.filter((t) => !(t.type === "project" ? projects : agents).has(t.name));
    if (missing.length > 0) {
      res.status(400).json({ error: `Não encontrado: ${missing.map((t) => `${t.type === "project" ? "projeto" : "agente"} ${t.name}`).join(", ")}.` });
      return;
    }
  }
  try {
    const account = claudeAccounts.update(id, { label, mode: mode as Exclude<ClaudeAccountMode, "personal"> | undefined, targets: requested });
    res.json(accountView(account));
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

claudeAccountsRouter.delete("/:id", (req, res) => {
  const id = String(req.params.id);
  if (!claudeAccounts.get(id)) {
    res.status(404).json({ error: "Conta Claude não encontrada." });
    return;
  }
  try {
    claudeAccounts.remove(id);
  } catch (err) {
    res.status(409).json({ error: errorMessage(err) });
    return;
  }
  executionManager.releaseClaudeAccount(id);
  res.json({ ok: true });
});

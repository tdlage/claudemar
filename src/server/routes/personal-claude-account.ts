import { Router, type Request, type Response } from "express";
import { claudeAccounts } from "../../claude/accounts.js";
import { cancelClaudeLogin, completeClaudeLogin, startClaudeLogin } from "../../claude/oauth-login.js";
import { executionManager } from "../../execution-manager.js";

// Conta Claude pessoal do usuário logado (no máximo uma): usada só nas execuções dele nos seus agentes.
export const personalClaudeAccountRouter = Router();

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function ownerOf(req: Request, res: Response): { userId: string; name: string } | null {
  const ctx = req.ctx;
  if (ctx?.role !== "user" || !ctx.userId) {
    res.status(403).json({ error: "Disponível só para usuários; o administrador gerencia as contas em Configurações." });
    return null;
  }
  return { userId: ctx.userId, name: ctx.name };
}

function personalView(userId: string) {
  const account = claudeAccounts.personalOf(userId);
  if (!account) return { account: null };
  const status = claudeAccounts.statusOf(account.id);
  return {
    account: {
      id: account.id,
      label: account.label,
      email: account.email,
      organizationName: account.organizationName,
      subscriptionType: account.subscriptionType,
      ...status,
      usage: claudeAccounts.usageOf(account.id),
    },
  };
}

personalClaudeAccountRouter.get("/", async (req, res) => {
  const owner = ownerOf(req, res);
  if (!owner) return;
  const account = claudeAccounts.personalOf(owner.userId);
  if (account) await claudeAccounts.refreshUsage(account.id, req.query.force === "1");
  res.json(personalView(owner.userId));
});

personalClaudeAccountRouter.post("/login", (req, res) => {
  const owner = ownerOf(req, res);
  if (!owner) return;
  res.json(startClaudeLogin({ accountId: claudeAccounts.personalOf(owner.userId)?.id ?? null, ownerUserId: owner.userId }));
});

personalClaudeAccountRouter.post("/login/complete", async (req, res) => {
  const owner = ownerOf(req, res);
  if (!owner) return;
  const loginId = typeof req.body?.loginId === "string" ? req.body.loginId : "";
  const code = typeof req.body?.code === "string" ? req.body.code : "";
  try {
    const { grant, request } = await completeClaudeLogin(loginId, code, owner.userId);
    const previous = claudeAccounts.personalOf(owner.userId);
    const { account, existing } = await claudeAccounts.completeLogin(grant, { ...request, ownerName: owner.name });
    if (previous && previous.accountUuid !== account.accountUuid) executionManager.releaseClaudeAccount(account.id);
    res.json({ account: { ...account, ...claudeAccounts.statusOf(account.id) }, existing });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

personalClaudeAccountRouter.post("/login/cancel", (req, res) => {
  const owner = ownerOf(req, res);
  if (!owner) return;
  if (typeof req.body?.loginId === "string") cancelClaudeLogin(req.body.loginId, owner.userId);
  res.json({ ok: true });
});

personalClaudeAccountRouter.delete("/", (req, res) => {
  const owner = ownerOf(req, res);
  if (!owner) return;
  const account = claudeAccounts.personalOf(owner.userId);
  if (!account) {
    res.status(404).json({ error: "Você não tem conta Claude conectada." });
    return;
  }
  try {
    claudeAccounts.remove(account.id);
  } catch (err) {
    res.status(409).json({ error: errorMessage(err) });
    return;
  }
  executionManager.releaseClaudeAccount(account.id);
  res.json({ ok: true });
});

import { useCallback, useEffect, useState } from "react";
import { CheckCircle2, AlertTriangle, RefreshCw, Loader2 } from "lucide-react";
import { api } from "../../lib/api";
import { Modal } from "../shared/Modal";
import { Button } from "../shared/Button";
import { ClaudeLoginModal } from "./ClaudeLoginModal";
import { formatUsageReset, usageBarColor } from "../../lib/usage-format";
import type { PersonalClaudeAccount } from "../../lib/types";

const PLAN_LABEL: Record<string, string> = { max: "Max", pro: "Pro", team: "Team", enterprise: "Enterprise" };

interface Props {
  open: boolean;
  onClose: () => void;
}

function errorText(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

function accountStatus(account: PersonalClaudeAccount): { ok: boolean; text: string } {
  if (!account.credential.present) return { ok: false, text: "Sem credencial — reconecte a conta." };
  if (account.authError) return { ok: false, text: "O login da conta não vale mais — reconecte." };
  if (account.limitedUntil) {
    return { ok: false, text: `No limite de uso até ${new Date(account.limitedUntil).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" })}` };
  }
  return { ok: true, text: "Conectada" };
}

export function PersonalClaudeAccountModal({ open, onClose }: Props) {
  const [account, setAccount] = useState<PersonalClaudeAccount | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [loginOpen, setLoginOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback((force = false) => {
    api.get<{ account: PersonalClaudeAccount | null }>(`/claude-account${force ? "?force=1" : ""}`)
      .then((response) => {
        setAccount(response.account);
        setError(null);
      })
      .catch((err) => setError(errorText(err, "Falha ao carregar sua conta Claude")));
  }, []);

  useEffect(() => {
    if (open) refresh();
  }, [open, refresh]);

  const disconnect = async () => {
    if (!confirm("Desconectar sua conta Claude? Suas execuções nos seus agentes voltam a usar as contas do Claudemar.")) return;
    setBusy(true);
    try {
      await api.delete("/claude-account");
      refresh();
    } catch (err) {
      setError(errorText(err, "Falha ao desconectar"));
    } finally {
      setBusy(false);
    }
  };

  const status = account ? accountStatus(account) : null;

  return (
    <>
      <Modal open={open && !loginOpen} onClose={onClose} title="Minha conta Claude" size="lg">
        <div className="space-y-4 text-sm">
          <p className="text-text-muted">
            Conecte sua assinatura do Claude para que as suas execuções nos seus agentes usem a sua conta em vez das contas do
            Claudemar. Os conectores e recursos do claude.ai da sua conta (Gmail, Drive, Agenda…) ficam disponíveis nessas execuções.
            Se a conta atingir o limite de uso ou ficar desconectada, essas execuções falham até o limite liberar ou você reconectar.
            Cada usuário pode conectar uma conta.
          </p>

          {error && <p className="text-xs text-danger break-words">{error}</p>}
          {account === undefined && !error && <p className="text-text-muted">Carregando...</p>}

          {account === null && (
            <div className="flex justify-end">
              <Button size="sm" variant="primary" onClick={() => setLoginOpen(true)}>Conectar conta Claude</Button>
            </div>
          )}

          {account && status && (
            <div className="bg-surface border border-border rounded-lg px-4 py-3 space-y-3">
              <div className="flex items-start gap-3">
                {status.ok
                  ? <CheckCircle2 size={16} className="shrink-0 mt-0.5 text-success" />
                  : <AlertTriangle size={16} className="shrink-0 mt-0.5 text-warning" />}
                <div className="flex-1 min-w-0 space-y-0.5">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="font-medium text-text-primary truncate">{account.label}</span>
                    {account.subscriptionType && (
                      <span className="text-xs px-1.5 py-0.5 rounded bg-surface-hover text-text-muted">
                        {PLAN_LABEL[account.subscriptionType] ?? account.subscriptionType}
                      </span>
                    )}
                  </div>
                  {account.organizationName && <div className="text-xs text-text-muted truncate">{account.organizationName}</div>}
                  <div className={`text-xs ${status.ok ? "text-text-muted" : "text-warning"}`}>{status.text}</div>
                </div>
                <button
                  type="button"
                  onClick={() => refresh(true)}
                  className="p-1.5 rounded text-text-muted hover:text-accent hover:bg-accent/10"
                  title="Atualizar uso"
                >
                  <RefreshCw size={13} />
                </button>
              </div>

              <div className="space-y-2">
                {account.usage.windows.map((window) => {
                  const pct = Math.round(window.utilization);
                  return (
                    <div key={window.label}>
                      <div className="flex items-center justify-between mb-0.5 text-xs text-text-secondary">
                        <span className="font-semibold">{window.label}</span>
                        <span>
                          {pct}%
                          {window.resetsAt && <span className="ml-1 opacity-70">· libera em {formatUsageReset(window.resetsAt)}</span>}
                        </span>
                      </div>
                      <div className="h-2 bg-border rounded-full overflow-hidden">
                        <div className={`h-full rounded-full ${usageBarColor(pct)}`} style={{ width: `${Math.min(pct, 100)}%` }} />
                      </div>
                    </div>
                  );
                })}
                {account.usage.windows.length === 0 && (
                  <p className="text-xs text-text-muted">{account.usage.fetchedAt ? "Uso indisponível no momento." : "Carregando uso..."}</p>
                )}
              </div>

              <div className="flex justify-end gap-2">
                <Button size="sm" variant="secondary" disabled={busy || account.running > 0} onClick={disconnect}
                  title={account.running > 0 ? "Aguarde suas execuções em andamento terminarem" : undefined}>
                  {busy && <Loader2 size={14} className="mr-1 animate-spin" />}
                  Desconectar
                </Button>
                <Button size="sm" variant="primary" onClick={() => setLoginOpen(true)}>Reconectar ou trocar conta</Button>
              </div>
            </div>
          )}
        </div>
      </Modal>

      <ClaudeLoginModal
        open={loginOpen}
        personal
        account={account ? { id: account.id, label: account.label } : null}
        onClose={() => setLoginOpen(false)}
        onDone={() => refresh(true)}
      />
    </>
  );
}

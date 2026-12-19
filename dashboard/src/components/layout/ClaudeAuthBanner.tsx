import { useEffect, useState, useCallback } from "react";
import { AlertTriangle } from "lucide-react";
import { api } from "../../lib/api";
import { isAdmin } from "../../hooks/useAuth";
import { ClaudeLoginModal } from "./ClaudeLoginModal";
import type { ClaudeAccount, ClaudeAccountsResponse } from "../../lib/types";

function needsLogin(account: ClaudeAccount): boolean {
  return !account.credential.present || Boolean(account.authError);
}

export function ClaudeAuthBanner() {
  const [data, setData] = useState<ClaudeAccountsResponse | null>(null);
  const [login, setLogin] = useState<{ open: boolean; account: { id: string; label: string } | null }>({ open: false, account: null });
  const admin = isAdmin();

  const refresh = useCallback(() => {
    if (!admin) return;
    api.get<ClaudeAccountsResponse>("/system/claude-accounts").then(setData).catch(() => {});
  }, [admin]);

  useEffect(() => {
    if (!admin) return;
    refresh();
    const t = setInterval(refresh, 30000);
    return () => clearInterval(t);
  }, [admin, refresh]);

  if (!admin || !data) return null;

  const managed = data.accounts.filter((account) => account.mode !== "personal");
  const broken = managed.filter(needsLogin);
  const noAccounts = !data.loadError && managed.length === 0;
  const message = data.loadError
    ? data.loadError
    : noAccounts
      ? "Nenhuma conta Claude (subscription) conectada — as execuções nativas do Claude vão falhar até conectar uma."
      : broken.length === 1
        ? `A conta Claude "${broken[0].label}" está sem autenticação válida — as execuções que dependem dela vão falhar até reconectar.`
        : broken.length > 1
          ? `As contas Claude "${broken[0].label}" e mais ${broken.length - 1} estão sem autenticação válida — as execuções que dependem delas vão falhar até reconectar.`
          : null;
  if (!message && !login.open) return null;

  return (
    <>
      {message && (
        <div className="flex items-center gap-2 px-4 py-2 bg-warning/15 border-b border-warning/30 text-warning text-xs shrink-0">
          <AlertTriangle size={14} className="shrink-0" />
          <span className="flex-1 min-w-0">{message}</span>
          {!data.loadError && (
            <button
              onClick={() => setLogin({ open: true, account: broken[0] ? { id: broken[0].id, label: broken[0].label } : null })}
              className="shrink-0 px-2 py-1 rounded bg-warning/20 hover:bg-warning/30 font-medium transition-colors"
            >
              {noAccounts ? "Conectar" : "Reconectar"}
            </button>
          )}
        </div>
      )}
      <ClaudeLoginModal
        open={login.open}
        account={login.account}
        onClose={() => setLogin({ open: false, account: null })}
        onDone={refresh}
      />
    </>
  );
}

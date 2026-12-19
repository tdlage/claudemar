import { useState, useEffect, useCallback } from "react";
import { RefreshCw } from "lucide-react";
import { api } from "../../lib/api";
import type { ClaudeAccountUsage, UsageWindow } from "../../lib/types";
import { formatUsageReset as formatReset, usageBarColor as barColor } from "../../lib/usage-format";

interface ClaudeUsageResponse {
  accounts: ClaudeAccountUsage[];
  loadError: string | null;
}

interface CodexUsageResponse {
  windows?: UsageWindow[];
  error?: string;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : "Usage unavailable";
}

// Mensagens do backend vêm em português; o painel mantém o texto em inglês e expõe o detalhe no tooltip.
function claudeProblem(account: ClaudeAccountUsage): { text: string; detail: string } | null {
  if (account.authError) return { text: "Authentication failed — reconnect it in Settings.", detail: account.authError.message };
  if (account.error && account.windows.length === 0) return { text: "Usage unavailable.", detail: account.error };
  return null;
}

function assignment(account: ClaudeAccountUsage): string {
  if (account.mode === "pool") return "Shared pool";
  if (account.mode === "personal") return `Personal · ${account.ownerName ?? "user"}`;
  return account.targetCount > 0 ? `Dedicated · ${account.targetCount}` : "Dedicated · unused";
}

export function TokenUsage() {
  const [claude, setClaude] = useState<ClaudeUsageResponse | null>(null);
  const [claudeError, setClaudeError] = useState<string | null>(null);
  const [codex, setCodex] = useState<CodexUsageResponse | null>(null);
  const [loading, setLoading] = useState(false);

  const loadAll = useCallback((force = false) => {
    const query = force ? "?force=1" : "";
    return Promise.all([
      api.get<ClaudeUsageResponse>(`/system/claude-accounts/usage${query}`)
        .then((response) => {
          setClaude(response);
          setClaudeError(response.loadError ? "Claude accounts file is invalid. Fix it and reload the configuration." : null);
        })
        .catch((error) => setClaudeError(errorText(error))),
      api.get<CodexUsageResponse>(`/system/codex-usage${query}`)
        .then(setCodex)
        .catch((error) => setCodex({ error: errorText(error) })),
    ]);
  }, []);

  useEffect(() => {
    void loadAll();
    const interval = setInterval(() => void loadAll(), 300_000);
    return () => clearInterval(interval);
  }, [loadAll]);

  const refresh = () => {
    setLoading(true);
    void loadAll(true).finally(() => setLoading(false));
  };

  return (
    <div className="px-3 py-2 space-y-3">
      <div className="flex items-center justify-between">
        <span className="text-[11px] font-semibold text-text-secondary uppercase tracking-wider">Usage</span>
        <button
          onClick={refresh}
          className="text-text-muted hover:text-text-primary transition-colors"
          title="Refresh usage"
        >
          <RefreshCw size={11} className={loading ? "animate-spin" : ""} />
        </button>
      </div>

      <div className="space-y-2.5">
        <span className="block text-[10px] font-semibold text-text-muted uppercase tracking-wider">Claude</span>
        {claudeError && <p className="text-[10px] leading-tight text-danger break-words">{claudeError}</p>}
        {!claude && !claudeError && <p className="text-[10px] text-text-muted">Loading…</p>}
        {claude && !claude.loadError && claude.accounts.length === 0 && (
          <p className="text-[10px] text-text-muted">No Claude accounts connected.</p>
        )}
        {claude?.accounts.map((account) => {
          const problem = claudeProblem(account);
          return (
          <div key={account.id} className="space-y-1.5">
            <div className="min-w-0">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold text-text-primary truncate" title={account.email ?? account.label}>{account.label}</span>
                <span className="shrink-0 text-[10px] text-text-muted">{assignment(account)}</span>
              </div>
              {account.email && account.email !== account.label && (
                <span className="block text-[10px] text-text-muted truncate">{account.email}</span>
              )}
            </div>
            {account.limitedUntil && (
              <p className="text-[10px] leading-tight text-warning">
                Limit reached · resets in {formatReset(new Date(account.limitedUntil).toISOString())}
              </p>
            )}
            <UsageBars
              windows={account.windows}
              error={problem?.text ?? null}
              detail={problem?.detail}
              loading={account.fetchedAt === null}
            />
          </div>
          );
        })}
      </div>

      <div className="space-y-1.5">
        <span className="block text-[10px] font-semibold text-text-muted uppercase tracking-wider">OpenAI</span>
        <UsageBars windows={codex?.windows ?? []} error={codex?.error ?? null} loading={codex === null} />
      </div>
    </div>
  );
}

interface UsageBarsProps {
  windows: UsageWindow[];
  error: string | null;
  detail?: string;
  loading: boolean;
}

function UsageBars({ windows, error, detail, loading }: UsageBarsProps) {
  const bars = windows.map((window) => ({
    label: window.label,
    pct: Math.round(window.utilization),
    reset: window.resetsAt,
  }));

  return (
    <div className="space-y-1.5">
      {error && <p className="text-[10px] leading-tight text-danger break-words" title={detail}>{error}</p>}
      {!error && bars.length === 0 && <p className="text-[10px] text-text-muted">{loading ? "Loading…" : "No usage data."}</p>}
      {bars.map((b) => (
        <div key={b.label}>
          <div className="flex items-center justify-between mb-0.5">
            <span className="text-[11px] font-semibold text-text-secondary">{b.label}</span>
            <span className="text-[11px] font-medium text-text-secondary">
              {b.pct}%
              {b.reset && <span className="ml-1 opacity-70">· {formatReset(b.reset)}</span>}
            </span>
          </div>
          <div className="h-2 bg-border rounded-full overflow-hidden">
            <div
              className={`h-full rounded-full transition-all ${barColor(b.pct)}`}
              style={{ width: `${Math.min(b.pct, 100)}%` }}
            />
          </div>
        </div>
      ))}
    </div>
  );
}

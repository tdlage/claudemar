import { useCallback, useEffect, useMemo, useState } from "react";
import { UserCircle, CheckCircle2, AlertTriangle, Plus, Pencil, Trash2, RefreshCw, Loader2 } from "lucide-react";
import { api } from "../../lib/api";
import { ClaudeLoginModal } from "./ClaudeLoginModal";
import type { ClaudeAccount, ClaudeAccountMode, ClaudeAccountTarget, ClaudeAccountTargets, ClaudeAccountsResponse } from "../../lib/types";

const PLAN_LABEL: Record<string, string> = { max: "Max", pro: "Pro", team: "Team", enterprise: "Enterprise" };
const TARGET_LABEL: Record<ClaudeAccountTarget["type"], string> = { project: "projeto", agent: "agente" };

const inputClass = "w-full bg-bg border border-border rounded-md px-3 py-1.5 text-sm text-text-primary placeholder:text-text-muted focus:outline-none focus:border-accent";
const iconButton = "p-1.5 rounded text-text-muted hover:bg-accent/10 transition-colors disabled:opacity-40 disabled:pointer-events-none";

function targetKey(target: ClaudeAccountTarget): string {
  return `${target.type}:${target.name}`;
}

function parseTargetKey(key: string): ClaudeAccountTarget {
  const separator = key.indexOf(":");
  return { type: key.slice(0, separator) as ClaudeAccountTarget["type"], name: key.slice(separator + 1) };
}

function errorText(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

function accountStatus(account: ClaudeAccount): { ok: boolean; text: string } {
  if (!account.credential.present) return { ok: false, text: "Sem credencial — reconecte a conta." };
  if (account.authError) return { ok: false, text: `Erro de autenticação na última tentativa — reconecte. ${account.authError.message}` };
  if (account.limitedUntil) {
    return { ok: false, text: `No limite de uso até ${new Date(account.limitedUntil).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" })}` };
  }
  if (account.running > 0) return { ok: true, text: `Conectada · ${account.running} execução(ões) em andamento` };
  return { ok: true, text: "Conectada" };
}

function usageDescription(account: ClaudeAccount): string {
  if (account.mode === "pool") return "Pool compartilhado";
  if (account.mode === "personal") return `Conta pessoal de ${account.ownerName ?? "usuário"} — usada só nas execuções dele nos agentes dele`;
  if (account.targets.length === 0) return "Dedicada, sem projetos ou agentes — não está sendo usada";
  return `Dedicada a ${account.targets.map((t) => `${TARGET_LABEL[t.type]} ${t.name}`).join(", ")}`;
}

interface EditorProps {
  account: ClaudeAccount;
  targets: ClaudeAccountTargets;
  owners: Map<string, ClaudeAccount>;
  onSaved: () => void;
  onCancel: () => void;
}

function AccountEditor({ account, targets, owners, onSaved, onCancel }: EditorProps) {
  const [label, setLabel] = useState(account.label);
  const [mode, setMode] = useState<Exclude<ClaudeAccountMode, "personal">>(account.mode === "dedicated" ? "dedicated" : "pool");
  const [selected, setSelected] = useState<Set<string>>(() => new Set(account.targets.map(targetKey)));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const toggle = (key: string) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const save = async () => {
    if (!label.trim()) {
      setError("Informe um nome para a conta.");
      return;
    }
    if (mode === "dedicated" && selected.size === 0) {
      setError("Selecione ao menos um projeto ou agente para a conta dedicada.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await api.patch(`/system/claude-accounts/${encodeURIComponent(account.id)}`, {
        label: label.trim(),
        mode,
        targets: mode === "dedicated" ? [...selected].map(parseTargetKey) : [],
      });
      onSaved();
    } catch (err) {
      setError(errorText(err, "Falha ao salvar a conta"));
    } finally {
      setSaving(false);
    }
  };

  const renderTargets = (type: ClaudeAccountTarget["type"], names: string[], title: string) => (
    <div>
      <span className="block text-xs font-medium text-text-muted mb-2">
        {title} ({names.filter((name) => selected.has(targetKey({ type, name }))).length}/{names.length})
      </span>
      <div className="space-y-1 max-h-56 overflow-y-auto">
        {names.map((name) => {
          const key = targetKey({ type, name });
          const owner = owners.get(key);
          return (
            <label key={key} className="flex items-center gap-2 px-2 py-1 rounded hover:bg-surface-hover cursor-pointer">
              <input
                type="checkbox"
                checked={selected.has(key)}
                onChange={() => toggle(key)}
                className="rounded border-border text-accent focus:ring-accent"
              />
              <span className="text-sm text-text-primary truncate">{name}</span>
              {owner && owner.id !== account.id && (
                <span className="text-[11px] text-text-muted truncate">usa "{owner.label}"</span>
              )}
            </label>
          );
        })}
        {names.length === 0 && <span className="text-xs text-text-muted">Nenhum {TARGET_LABEL[type]} cadastrado</span>}
      </div>
    </div>
  );

  return (
    <div className="border-t border-border px-4 py-4 space-y-4">
      <div>
        <label className="block text-xs font-medium text-text-muted mb-1">Nome</label>
        <input type="text" value={label} maxLength={80} onChange={(e) => setLabel(e.target.value)} className={inputClass} />
      </div>

      <fieldset className="space-y-2">
        <legend className="block text-xs font-medium text-text-muted mb-1">Uso da conta</legend>
        <label className="flex items-start gap-2 cursor-pointer">
          <input type="radio" name={`mode-${account.id}`} checked={mode === "pool"} onChange={() => setMode("pool")} className="mt-1" />
          <span className="text-sm text-text-secondary">
            <strong className="text-text-primary">Pool compartilhado</strong> — atende todos os projetos e agentes sem conta dedicada e o orquestrador.
          </span>
        </label>
        <label className="flex items-start gap-2 cursor-pointer">
          <input type="radio" name={`mode-${account.id}`} checked={mode === "dedicated"} onChange={() => setMode("dedicated")} className="mt-1" />
          <span className="text-sm text-text-secondary">
            <strong className="text-text-primary">Dedicada</strong> — só os projetos e agentes marcados usam esta conta, e eles deixam de usar o pool. Os conectores e recursos do claude.ai desta conta ficam liberados para todos os usuários desses projetos e agentes, não só para o administrador.
          </span>
        </label>
      </fieldset>

      {mode === "dedicated" && (
        <div className="space-y-2">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {renderTargets("project", targets.projects, "Projetos")}
            {renderTargets("agent", targets.agents, "Agentes")}
          </div>
          <p className="text-xs text-text-muted">
            Um projeto ou agente marcado que já usa outra conta dedicada passa para esta.
          </p>
        </div>
      )}

      {error && <p className="text-xs text-danger break-words">{error}</p>}

      <div className="flex justify-end gap-2">
        <button
          onClick={onCancel}
          className="px-3 py-1.5 text-xs rounded-md text-text-muted hover:text-text-primary hover:bg-surface-hover transition-colors"
        >
          Cancelar
        </button>
        <button
          onClick={save}
          disabled={saving}
          className="flex items-center gap-1.5 px-3 py-1.5 text-xs rounded-md bg-accent text-white hover:bg-accent-hover disabled:opacity-50 disabled:pointer-events-none transition-colors"
        >
          {saving && <Loader2 size={12} className="animate-spin" />}
          Salvar
        </button>
      </div>
    </div>
  );
}

export function ClaudeAccountsSection() {
  const [data, setData] = useState<ClaudeAccountsResponse | null>(null);
  const [targets, setTargets] = useState<ClaudeAccountTargets>({ projects: [], agents: [] });
  const [login, setLogin] = useState<{ open: boolean; account: { id: string; label: string } | null }>({ open: false, account: null });
  const [editingId, setEditingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(() => {
    api.get<ClaudeAccountsResponse>("/system/claude-accounts")
      .then((response) => {
        setData(response);
        setError(null);
      })
      .catch((err) => setError(errorText(err, "Falha ao carregar as contas Claude")));
  }, []);

  const loadTargets = useCallback(() => {
    api.get<ClaudeAccountTargets>("/system/claude-accounts/targets").then(setTargets).catch(() => {});
  }, []);

  useEffect(() => {
    refresh();
    loadTargets();
  }, [refresh, loadTargets]);

  const accounts = useMemo(() => data?.accounts ?? [], [data]);
  const poolReady = accounts.some((a) => a.mode === "pool" && a.credential.present);

  const owners = useMemo(() => {
    const map = new Map<string, ClaudeAccount>();
    for (const account of accounts) {
      if (account.mode !== "dedicated") continue;
      for (const target of account.targets) map.set(targetKey(target), account);
    }
    return map;
  }, [accounts]);

  const remove = async (account: ClaudeAccount) => {
    const consequences = [
      account.mode === "dedicated" && account.targets.length > 0 ? "Os projetos e agentes dela voltam a usar o pool compartilhado." : "",
      account.mode === "personal" ? `As execuções de ${account.ownerName ?? "o usuário"} voltam a usar as contas do Claudemar.` : "",
      account.usesDefaultDir ? "A credencial do diretório padrão do Claude Code (~/.claude) não é apagada." : "",
    ].filter(Boolean).join(" ");
    if (!confirm(`Remover a conta "${account.label}"?${consequences ? ` ${consequences}` : ""}`)) return;
    try {
      await api.delete(`/system/claude-accounts/${encodeURIComponent(account.id)}`);
      if (editingId === account.id) setEditingId(null);
      refresh();
    } catch (err) {
      setError(errorText(err, "Falha ao remover a conta"));
    }
  };

  const startEditing = (accountId: string) => {
    loadTargets();
    setEditingId(editingId === accountId ? null : accountId);
  };

  return (
    <section className="space-y-4">
      <h2 className="text-sm font-semibold text-text-primary border-b border-border pb-2 flex items-center gap-2">
        <UserCircle size={14} className="text-text-muted" /> Contas Claude (subscription)
      </h2>
      <p className="text-sm text-text-muted">
        Contas OAuth usadas pelas execuções nativas (perfil com Base URL vazia), todas ativas ao mesmo tempo. Uma conta no
        <strong> pool compartilhado</strong> atende os projetos, agentes e o orquestrador que não têm conta dedicada; o pool
        escolhe a conta com mais folga de uso e, se ela atingir o limite antes de rodar ferramentas, a execução segue em outra
        conta do pool. Uma conta <strong>dedicada</strong> atende só os projetos e agentes escolhidos, que passam a usar apenas ela. Os conectores e
        recursos do claude.ai das contas do pool são só do administrador; os de uma conta dedicada valem para qualquer usuário dos alvos dela.
        Cada usuário pode conectar uma <strong>conta pessoal</strong> pelo menu lateral, usada só nas execuções dele nos agentes dele.
      </p>

      {data?.loadError && <p className="text-xs text-danger break-words">{data.loadError}</p>}
      {error && <p className="text-xs text-danger break-words">{error}</p>}
      {data && !data.loadError && !poolReady && (
        <div className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning">
          <AlertTriangle size={14} className="shrink-0 mt-0.5" />
          <span>Nenhuma conta conectada no pool: o orquestrador e os projetos e agentes sem conta dedicada não conseguem usar os modelos Claude nativos.</span>
        </div>
      )}

      <div className="space-y-2">
        {data == null && !error && <p className="text-sm text-text-muted">Carregando...</p>}
        {accounts.map((account) => {
          const status = accountStatus(account);
          const editing = editingId === account.id;
          const identity = [account.email, account.organizationName].filter(Boolean).join(" · ");
          return (
            <div key={account.id} className="bg-surface border border-border rounded-lg overflow-hidden">
              <div className="flex flex-wrap sm:flex-nowrap items-start gap-3 px-4 py-3">
                {status.ok
                  ? <CheckCircle2 size={16} className="shrink-0 mt-0.5 text-success" />
                  : <AlertTriangle size={16} className="shrink-0 mt-0.5 text-warning" />}
                <div className="flex-1 min-w-[180px] space-y-0.5">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="text-sm font-medium text-text-primary truncate">{account.label}</span>
                    {account.subscriptionType && (
                      <span className="text-xs px-1.5 py-0.5 rounded bg-surface-hover text-text-muted">
                        {PLAN_LABEL[account.subscriptionType] ?? account.subscriptionType}
                      </span>
                    )}
                  </div>
                  {identity && <div className="text-xs text-text-muted truncate">{identity}</div>}
                  <div className="text-xs text-text-secondary">{usageDescription(account)}</div>
                  <div className={`text-xs break-words ${status.ok ? "text-text-muted" : "text-warning"}`}>{status.text}</div>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  {account.mode !== "personal" && (
                    <>
                      <button onClick={() => startEditing(account.id)} className={`${iconButton} hover:text-accent`} title="Editar nome e uso">
                        <Pencil size={13} />
                      </button>
                      <button
                        onClick={() => setLogin({ open: true, account: { id: account.id, label: account.label } })}
                        className={`${iconButton} hover:text-accent`}
                        title="Reconectar"
                      >
                        <RefreshCw size={13} />
                      </button>
                    </>
                  )}
                  <button
                    onClick={() => void remove(account)}
                    disabled={account.running > 0}
                    className={`${iconButton} hover:text-danger`}
                    title={account.running > 0 ? "Em uso por execuções em andamento" : "Remover"}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>
              {editing && (
                <AccountEditor
                  key={account.id}
                  account={account}
                  targets={targets}
                  owners={owners}
                  onCancel={() => setEditingId(null)}
                  onSaved={() => {
                    setEditingId(null);
                    refresh();
                  }}
                />
              )}
            </div>
          );
        })}
      </div>

      <button
        onClick={() => setLogin({ open: true, account: null })}
        disabled={Boolean(data?.loadError)}
        className="flex items-center gap-1.5 px-3 py-1.5 text-xs rounded-md bg-accent text-white hover:bg-accent-hover disabled:opacity-50 disabled:pointer-events-none transition-colors"
      >
        <Plus size={13} /> Adicionar conta
      </button>

      <ClaudeLoginModal
        open={login.open}
        account={login.account}
        onClose={() => setLogin({ open: false, account: null })}
        onDone={refresh}
      />
    </section>
  );
}

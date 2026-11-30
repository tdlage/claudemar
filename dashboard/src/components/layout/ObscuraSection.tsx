import { useCallback, useEffect, useState } from "react";
import { Globe, CheckCircle2, AlertTriangle, Loader2 } from "lucide-react";
import { api } from "../../lib/api";
import type { ObscuraStatus } from "../../lib/types";

const POLL_INTERVAL_MS = 3000;

function statusLabel(status: ObscuraStatus | null): string {
  if (status == null) return "Verificando...";
  switch (status.state) {
    case "ready": return `Instalado (v${status.version}) e disponível em todos os agentes e projetos`;
    case "installing": return `Baixando e instalando a v${status.version}...`;
    case "missing": return "Não instalado";
    case "unsupported": return `Sem build do Obscura para esta plataforma (${status.platform})`;
    case "error": {
      const retry = status.nextRetryAt ? ` Nova tentativa automática às ${new Date(status.nextRetryAt).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}.` : "";
      return `Falha na instalação: ${status.error ?? "erro desconhecido"}.${retry}`;
    }
  }
}

function StatusIcon({ state }: { state: ObscuraStatus["state"] | undefined }) {
  if (state === "ready") return <CheckCircle2 size={16} className="shrink-0 text-success" />;
  if (state === "installing" || state === undefined) return <Loader2 size={16} className="shrink-0 text-text-muted animate-spin" />;
  return <AlertTriangle size={16} className="shrink-0 text-warning" />;
}

export function ObscuraSection() {
  const [status, setStatus] = useState<ObscuraStatus | null>(null);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ type: "ok" | "err"; text: string } | null>(null);

  const refresh = useCallback(() => {
    api.get<ObscuraStatus>("/system/obscura").then(setStatus).catch(() => {});
  }, []);

  useEffect(() => { refresh(); }, [refresh]);

  useEffect(() => {
    if (status?.state !== "installing") return;
    const timer = setInterval(refresh, POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [status?.state, refresh]);

  const install = async () => {
    try {
      setStatus(await api.post<ObscuraStatus>("/system/obscura/install"));
    } catch (err) {
      setMessage({ type: "err", text: err instanceof Error ? err.message : "Falha ao iniciar a instalação" });
    }
  };

  const toggleStealth = async (stealth: boolean) => {
    setSaving(true);
    setMessage(null);
    try {
      setStatus(await api.put<ObscuraStatus>("/system/obscura", { stealth }));
      setMessage({ type: "ok", text: "Salvo. Vale para as próximas mensagens." });
    } catch (err) {
      setMessage({ type: "err", text: err instanceof Error ? err.message : "Falha ao salvar" });
    } finally {
      setSaving(false);
    }
  };

  const canInstall = status?.state === "missing" || status?.state === "error";

  return (
    <section className="space-y-4">
      <h2 className="text-sm font-semibold text-text-primary border-b border-border pb-2 flex items-center gap-2">
        <Globe size={14} className="text-text-muted" /> Navegador headless (Obscura)
      </h2>
      <p className="text-sm text-text-muted">
        Navegador com JavaScript real disponível em todos os agentes, projetos e no orquestrador, nos runtimes Claude e
        Codex: as tools <span className="font-mono">mcp__obscura__*</span> navegam, preenchem formulários, tiram screenshots
        e geram PDFs, e o CLI <span className="font-mono">obscura</span> fica no PATH para coleta em lote. Cada sessão
        começa com o navegador limpo, e endereços locais e de rede privada ficam bloqueados.
      </p>

      <div className="bg-surface border border-border rounded-lg px-4 py-3 flex flex-wrap sm:flex-nowrap items-center gap-3">
        <StatusIcon state={status?.state} />
        <div className="flex-1 min-w-[160px] text-sm text-text-secondary break-words">{statusLabel(status)}</div>
        {canInstall && (
          <button
            onClick={() => void install()}
            className="shrink-0 px-3 py-1.5 text-xs rounded-md bg-accent text-white hover:bg-accent-hover transition-colors"
          >
            {status?.state === "error" ? "Tentar novamente" : "Instalar"}
          </button>
        )}
      </div>

      <label className={`flex items-start gap-3 cursor-pointer ${saving || !status ? "opacity-70" : ""}`}>
        <input
          type="checkbox"
          className="mt-0.5"
          checked={status?.stealth ?? false}
          disabled={saving || !status}
          onChange={(e) => void toggleStealth(e.target.checked)}
        />
        <span className="space-y-1">
          <span className="block text-sm font-medium text-text-primary">Modo stealth</span>
          <span className="block text-xs text-text-muted">
            Fingerprint de navegador consistente, TLS idêntico ao do Chrome e bloqueio de trackers, para sites com proteção
            anti-bot. Deixe desligado se não precisar.
          </span>
        </span>
      </label>
      <div className="flex justify-end min-h-4" aria-live="polite">
        {saving ? (
          <span className="text-xs text-text-muted">Salvando…</span>
        ) : message ? (
          <span className={`text-xs ${message.type === "ok" ? "text-success" : "text-danger"}`}>{message.text}</span>
        ) : null}
      </div>
    </section>
  );
}

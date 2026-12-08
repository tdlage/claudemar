import { useEffect, useState } from "react";
import { Loader2, Sparkles } from "lucide-react";
import { formatDistanceToNow } from "date-fns";
import { ptBR } from "date-fns/locale";
import { api } from "../../lib/api";
import { runtimeLabel } from "../../lib/runtime";
import { Button } from "../shared/Button";
import { Modal } from "../shared/Modal";
import { useToast } from "../shared/Toast";
import type { SkillSourceSession } from "../../lib/types";

interface CreateSkillModalProps {
  agentName: string;
  onClose: () => void;
  onStarted: (executionId: string) => void;
}

const fieldClass = "w-full bg-surface border border-border rounded-md px-3 py-2 text-sm text-text-primary placeholder:text-text-muted focus:outline-none focus:border-accent";

function executionsLabel(count: number): string {
  return count === 1 ? "1 execução" : `${count} execuções`;
}

export function CreateSkillModal({ agentName, onClose, onStarted }: CreateSkillModalProps) {
  const { addToast } = useToast();
  const [request, setRequest] = useState("");
  const [sessions, setSessions] = useState<SkillSourceSession[] | null>(null);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [sourceSessionId, setSourceSessionId] = useState("");
  const [starting, setStarting] = useState(false);

  useEffect(() => {
    api.get<{ sessions: SkillSourceSession[] }>(`/agents/${agentName}/skill-sessions`)
      .then((data) => setSessions(data.sessions))
      .catch((err) => setSessionsError(err instanceof Error && err.message ? err.message : "Falha ao carregar as sessões"));
  }, [agentName]);

  const start = async () => {
    setStarting(true);
    try {
      const result = await api.post<{ id: string }>("/executions", {
        targetType: "agent",
        targetName: agentName,
        prompt: request.trim(),
        permissionMode: "bypassPermissions",
        skillCreation: sourceSessionId ? { sourceSessionId } : {},
      });
      onStarted(result.id);
    } catch (err) {
      addToast("error", err instanceof Error && err.message ? err.message : "Falha ao iniciar a criação da skill");
      setStarting(false);
    }
  };

  return (
    <Modal open onClose={onClose} title="Criar skill" size="lg" dismissible={!starting}>
      <div className="space-y-4">
        <p className="text-xs text-text-muted">
          Descreva o que você precisa. O agente usa o skill-creator da Anthropic para entrevistar você na aba Conversa, escrever a skill e gravá-la neste agente.
          A criação abre uma sessão nova; a sessão atual continua no seletor de sessões.
        </p>

        <label className="block space-y-1">
          <span className="text-xs text-text-secondary">O que a skill deve fazer?</span>
          <textarea
            value={request}
            onChange={(e) => setRequest(e.target.value)}
            rows={5}
            autoFocus
            placeholder="Ex.: toda segunda eu recebo a planilha de vendas e preciso de um resumo por região, com os três maiores desvios e um gráfico."
            className={fieldClass}
          />
        </label>

        <fieldset className="space-y-2">
          <legend className="text-xs text-text-secondary">Basear em uma sessão deste agente (opcional)</legend>
          <p className="text-[11px] text-text-muted">
            Escolha uma conversa em que o agente já fez esse trabalho. O histórico dela, com os pedidos, as respostas, os comandos e os arquivos alterados, é entregue ao criador da skill.
          </p>
          {sessionsError && <p role="alert" className="text-xs text-red-400">{sessionsError}</p>}
          {!sessions && !sessionsError && <div role="status" className="flex items-center gap-2 text-xs text-text-muted"><Loader2 size={12} className="animate-spin" /> Carregando sessões…</div>}
          {sessions && (
            <div className="max-h-64 overflow-y-auto divide-y divide-border border border-border rounded-md">
              <label className="flex items-start gap-2 px-3 py-2 cursor-pointer">
                <input type="radio" name="skill-source-session" className="mt-1" checked={sourceSessionId === ""} onChange={() => setSourceSessionId("")} />
                <span className="text-sm text-text-primary">Nenhuma sessão<span className="block text-[11px] text-text-muted">Começar só pela descrição acima.</span></span>
              </label>
              {sessions.map((session) => (
                <label key={session.sessionId} className="flex items-start gap-2 px-3 py-2 cursor-pointer">
                  <input
                    type="radio"
                    name="skill-source-session"
                    className="mt-1"
                    checked={sourceSessionId === session.sessionId}
                    onChange={() => setSourceSessionId(session.sessionId)}
                  />
                  <span className="min-w-0">
                    <span className="text-sm text-text-primary font-mono">{session.name}</span>
                    <span className="ml-2 text-[11px] text-text-muted">
                      {runtimeLabel(session.runtime)} · {executionsLabel(session.executions)} · {formatDistanceToNow(new Date(session.lastActivityAt), { addSuffix: true, locale: ptBR })}
                    </span>
                    <span className="block text-[11px] text-text-secondary line-clamp-2">{session.firstPrompt}</span>
                  </span>
                </label>
              ))}
            </div>
          )}
          {sessions && sessions.length === 0 && <p className="text-[11px] text-text-muted">Este agente ainda não tem sessões com histórico.</p>}
        </fieldset>

        <div className="flex justify-end gap-2">
          <Button size="sm" variant="ghost" disabled={starting} onClick={onClose}>Cancelar</Button>
          <Button size="sm" disabled={starting || !request.trim()} onClick={() => void start()}>
            <Sparkles size={13} /> {starting ? "Iniciando…" : "Começar"}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

import { useCallback, useEffect, useState } from "react";
import { formatDistanceToNow } from "date-fns";
import { ptBR } from "date-fns/locale";
import { ExternalLink } from "lucide-react";
import { api } from "../lib/api";
import type { ConnectorAction, ConnectorOverview } from "../lib/types";
import { Alert } from "../vendor/dantui";
import { CopyButton } from "../components/shared/CopyButton";
import { ErrorState, LoadingState } from "../components/shared/PageState";
import { ConnectionList } from "../components/widgets/ConnectionList";
import { WidgetPrompts } from "../components/widgets/WidgetPrompts";

const CLAUDE_CONNECTORS_URL = "https://claude.ai/customize/connectors";

const ACTION_LABELS: Record<ConnectorAction["tool"], string> = {
  send_request: "Pedido",
  answer_question: "Resposta",
};

function Panel({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return (
    <section className="workspace-panel" aria-labelledby={id}>
      <div className="panel-heading"><h2 id={id}>{title}</h2></div>
      {children}
    </section>
  );
}

function ConnectSteps({ mcpUrl }: { mcpUrl: string }) {
  return (
    <ol className="p-5 space-y-4 text-sm text-text-secondary list-decimal list-inside">
      <li>
        Abra os{" "}
        <a href={CLAUDE_CONNECTORS_URL} target="_blank" rel="noreferrer" className="text-accent">
          conectores do Claude <ExternalLink size={12} className="inline align-baseline" />
        </a>
        , toque em adicionar e escolha o conector personalizado. Use a mesma conta do aplicativo no celular.
      </li>
      <li>
        Cole este endereço e dê o nome Claudemar:
        <span className="mt-2 flex items-center gap-2 bg-bg border border-border rounded-md px-3 py-2">
          <code className="text-xs text-text-primary break-all flex-1">{mcpUrl}</code>
          <CopyButton value={mcpUrl} title="Copiar endereço do conector" />
        </span>
      </li>
      <li>Se ele perguntar como entrar, escolha OAuth com registro automático (DCR). Não há senha nem chave para copiar.</li>
      <li>O Claudemar abre nesta conta e pergunta quais agentes e projetos liberar. Marque só os que você quer no celular.</li>
    </ol>
  );
}

function ActionLog({ actions }: { actions: ConnectorAction[] }) {
  if (actions.length === 0) return <p className="p-5 text-sm text-text-muted">Pedidos e respostas enviados pelo Claude aparecem aqui.</p>;
  return (
    <ul className="divide-y divide-border">
      {actions.map((action) => (
        <li key={`${action.at}:${action.summary}`} className="px-5 py-3 text-xs space-y-0.5">
          <p className="text-text-primary break-words">{action.summary}</p>
          <p className="text-text-muted">
            {ACTION_LABELS[action.tool]} para {action.target.name} · {formatDistanceToNow(new Date(action.at), { addSuffix: true, locale: ptBR })}
            {!action.ok && <span className="text-danger"> · não foi aceito</span>}
          </p>
        </li>
      ))}
    </ul>
  );
}

export function WidgetsPage() {
  const [data, setData] = useState<ConnectorOverview | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(() => {
    api.get<ConnectorOverview>("/connector")
      .then((overview) => {
        setData(overview);
        setError("");
      })
      .catch(() => setError("Não foi possível carregar seus widgets."));
  }, []);
  useEffect(() => {
    load();
    const refresh = () => { if (document.visibilityState === "visible") load(); };
    document.addEventListener("visibilitychange", refresh);
    return () => document.removeEventListener("visibilitychange", refresh);
  }, [load]);
  return (
    <div className="workspace-page">
      <div className="page-heading">
        <div>
          <p className="eyebrow">Workspace / Widgets</p>
          <h1>Widgets no celular<span className="text-accent">.</span></h1>
          <p className="page-description">
            Um widget do Claude para cada agente ou projeto: veja o andamento, responda perguntas e faça pedidos pelo Claude.
            Exige o app do Claude com plano Pro, Max ou Ultra, em iPhone com iOS 26.4 ou Android 12 em diante.
          </p>
        </div>
      </div>
      {error && <ErrorState message={error} onRetry={load} />}
      {!data && !error && <LoadingState />}
      {data?.setupIssue && <Alert tone="warning" title="O Claude ainda não consegue conectar">{data.setupIssue}</Alert>}
      {data && (
        <>
          {data.mcpUrl && <Panel id="widgets-connect" title="1. Conecte o Claude"><ConnectSteps mcpUrl={data.mcpUrl} /></Panel>}
          <Panel id="widgets-create" title="2. Peça o widget">
            <p className="px-5 pt-5 text-sm text-text-secondary">
              Copie o pedido, cole em uma conversa nova no app do Claude, toque em permitir e adicione o widget à tela inicial.
              Repita para cada agente ou projeto.
            </p>
            <WidgetPrompts available={data.targets} connections={data.connections} />
          </Panel>
          <Panel id="widgets-limits" title="O que esperar do widget">
            <ul className="p-5 space-y-2 text-sm text-text-secondary list-disc list-inside">
              <li>Ele não é ao vivo: o celular atualiza sozinho a cada 15 a 60 minutos. Toque em atualizar para ver o estado na hora.</li>
              <li>Para enviar um pedido, toque em “Pedir no Claude”. Uma página do Claudemar abre a conversa no app: escreva ou dite, envie, e o Claude repassa ao agente ou projeto.</li>
              <li>Se a conexão não executa sem aprovação, o widget mostra “Esperando aprovação” e você libera cada etapa no painel.</li>
              <li>A conexão vale por 90 dias. Depois disso, conecte o Claude de novo; os widgets continuam na tela.</li>
              <li>Para acompanhar em tempo real, toque em “Ver ao vivo”. No Claudemar você também pode digitar ou gravar um áudio.</li>
              <li>Abra o app do Claude ao menos uma vez por semana, ou o widget para de atualizar.</li>
              <li>Ele não envia notificação quando um agente pergunta algo.</li>
              <li>O que o widget mostra passa pela sua conta do Claude e fica visível na tela do celular.</li>
            </ul>
          </Panel>
          <Panel id="widgets-connections" title="Conexões">
            <ConnectionList connections={data.connections} available={data.targets} onChanged={load} />
          </Panel>
          <Panel id="widgets-actions" title="Enviado pelo Claude"><ActionLog actions={data.actions} /></Panel>
        </>
      )}
    </div>
  );
}

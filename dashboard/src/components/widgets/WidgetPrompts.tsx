import { Bot, Folder } from "lucide-react";
import { CopyButton } from "../shared/CopyButton";
import { sameTarget } from "../../lib/target";
import { widgetPrompt } from "../../lib/widgetPrompt";
import type { ConnectorConnection, ConnectorTarget } from "../../lib/types";

interface GrantedTarget {
  target: ConnectorTarget;
  canAct: boolean;
}

function grantedTargets(available: ConnectorTarget[], connections: ConnectorConnection[]): GrantedTarget[] {
  return available.flatMap((target) => {
    const grants = connections.filter((connection) => connection.targets.some((entry) => sameTarget(entry, target)));
    return grants.length > 0 ? [{ target, canAct: grants.some((grant) => grant.canAct) }] : [];
  });
}

interface WidgetPromptsProps {
  available: ConnectorTarget[];
  connections: ConnectorConnection[];
}

export function WidgetPrompts({ available, connections }: WidgetPromptsProps) {
  const granted = grantedTargets(available, connections);
  if (granted.length === 0) {
    return <p className="p-5 text-sm text-text-muted">Conecte o Claude primeiro. Os agentes e projetos que você liberar aparecem aqui, cada um com o seu pedido de widget.</p>;
  }
  return (
    <ul className="mt-5 border-t border-border divide-y divide-border">
      {granted.map(({ target, canAct }) => {
        const prompt = widgetPrompt({ target, canAct });
        const Icon = target.type === "agent" ? Bot : Folder;
        return (
          <li key={`${target.type}:${target.name}`} className="px-5 py-4 space-y-2">
            <div className="flex items-center gap-3">
              <Icon size={17} className="text-text-muted shrink-0" />
              <div className="min-w-0 flex-1">
                <p className="text-sm text-text-primary truncate">{target.name}</p>
                <p className="text-xs text-text-muted">{canAct ? "Acompanha, responde perguntas e faz pedidos pelo Claude" : "Só acompanha"}</p>
              </div>
              <CopyButton value={prompt} label="Copiar pedido" title={`Copiar o pedido de widget de ${target.name}`} />
            </div>
            <details className="text-xs text-text-muted">
              <summary className="cursor-pointer hover:text-accent">Ver o pedido</summary>
              <pre className="mt-2 max-h-72 overflow-y-auto whitespace-pre-wrap break-words bg-bg border border-border rounded-md p-3 text-text-secondary">{prompt}</pre>
            </details>
          </li>
        );
      })}
    </ul>
  );
}

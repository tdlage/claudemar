import { useEffect } from "react";
import { Link, useParams } from "react-router-dom";
import { MessageCircle, Smartphone } from "lucide-react";
import { claudeRequestUrl } from "../lib/claudeRequest";
import { useMobileViewport } from "../hooks/useMobile";
import { Brand } from "../components/shared/Brand";
import { RouteError } from "../components/shared/RouteError";
import { ThemeToggle } from "../components/shared/ThemeToggle";

export function AskClaudePage() {
  useMobileViewport();
  const { type, name } = useParams();
  useEffect(() => { document.title = "Pedir no Claude · Claudemar"; }, []);
  if (!name || (type !== "agent" && type !== "project")) return <RouteError notFound />;
  return (
    <div className="login-page">
      <header className="login-header">
        <Brand />
        <ThemeToggle />
      </header>
      <main className="consent-main">
        <section className="login-card" aria-labelledby="ask-title">
          <div className="login-card-rail">
            <span className="status-dot bg-accent" />
            <span>CLAUDEMAR / PEDIDO</span>
            <Smartphone size={14} />
          </div>
          <div className="login-card-body space-y-5">
            <h2 id="ask-title" className="break-words">Pedir a {name}</h2>
            <p className="text-sm text-text-secondary">
              O Claude abre uma conversa com o pedido já começado. Complete digitando ou ditando e envie: ele repassa a {name}.
            </p>
            <a href={claudeRequestUrl({ type, name })} className="dt-button dt-button--primary dt-button--md w-full">
              <MessageCircle size={16} /> Abrir no Claude
            </a>
            <Link to={`/${type === "agent" ? "agents" : "projects"}/${encodeURIComponent(name)}`} className="block text-center text-xs text-accent">
              Escrever no Claudemar
            </Link>
          </div>
        </section>
      </main>
    </div>
  );
}

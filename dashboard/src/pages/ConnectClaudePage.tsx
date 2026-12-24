import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { ShieldCheck, Smartphone } from "lucide-react";
import { api, ApiError } from "../lib/api";
import { isPasskeySupported, passkeyAssertion } from "../lib/passkey";
import type { ConnectorAccess, ConnectorAuthorization } from "../lib/types";
import { useAuth } from "../hooks/useAuth";
import { useMobileViewport } from "../hooks/useMobile";
import { Alert } from "../vendor/dantui";
import { Brand } from "../components/shared/Brand";
import { Button } from "../components/shared/Button";
import { LoadingState } from "../components/shared/PageState";
import { ThemeToggle } from "../components/shared/ThemeToggle";
import { AccessFields } from "../components/widgets/AccessFields";

const EXPIRED = "Este pedido de conexão expirou ou já foi usado. Volte ao Claude e conecte de novo.";

function failure(err: unknown): string {
  if (err instanceof ApiError) return err.status === 404 ? EXPIRED : err.message;
  if (err instanceof Error && err.name === "NotAllowedError") return "A confirmação com a passkey foi cancelada. Tente de novo.";
  return "Não foi possível falar com o Claudemar. Verifique sua conexão e tente novamente.";
}

function ConsentForm({ requestId, authorization }: { requestId: string; authorization: ConnectorAuthorization }) {
  const { switchAccount } = useAuth();
  const [access, setAccess] = useState<ConnectorAccess>({ canAct: false, autoApprove: false, targets: [] });
  const [busy, setBusy] = useState<"approve" | "deny" | null>(null);
  const [error, setError] = useState("");
  const decide = async (decision: "approve" | "deny") => {
    setBusy(decision);
    setError("");
    try {
      const { redirectUrl } = await api.post<{ redirectUrl: string }>(
        `/connector/authorizations/${encodeURIComponent(requestId)}/${decision}`,
        decision === "approve" ? { ...access, ...(authorization.passkeyRequired ? { method: "passkey", ...(await passkeyAssertion()) } : {}) } : undefined,
      );
      window.location.assign(redirectUrl);
    } catch (err) {
      setError(failure(err));
      setBusy(null);
    }
  };
  const hasTargets = authorization.targets.length > 0;
  const passkeyMissing = authorization.passkeyRequired && !isPasskeySupported();
  return (
    <div className="space-y-6">
      <div className="text-sm text-text-secondary space-y-2">
        <p>
          <strong className="text-text-primary">{authorization.clientName}</strong> quer acessar o Claudemar como{" "}
          <strong className="text-text-primary">{authorization.identity}</strong>
          {authorization.admin ? ", com acesso de administrador" : ""}.
        </p>
        <button type="button" className="text-xs text-accent" disabled={busy !== null} onClick={switchAccount}>Entrar com outra conta</button>
      </div>
      <Alert tone="warning" title="Você acabou de adicionar este conector?">
        Aprove só se foi você quem começou a conexão no seu Claude. Se recebeu este link de alguém, recuse.
      </Alert>
      {hasTargets
        ? <AccessFields available={authorization.targets} access={access} onChange={setAccess} mayAct={authorization.mayAct} disabled={busy !== null} />
        : <p className="text-sm text-text-muted">Você ainda não tem agentes ou projetos para liberar. Peça acesso ao administrador e conecte de novo.</p>}
      <p className="text-xs text-text-muted">
        Pedidos, mensagens e perguntas do que você marcar serão enviados à sua conta do Claude ({authorization.redirectHost}).
        A conexão vale por 90 dias. Você pode mudar ou revogar esse acesso quando quiser, em Widgets no celular.
      </p>
      {hasTargets && authorization.passkeyRequired && (
        <p className="text-xs text-text-secondary">
          {passkeyMissing
            ? "Este navegador não aceita passkeys, exigidas para liberar o acesso de administrador. Conecte o Claude em um aparelho que tenha a sua."
            : "Por ser acesso de administrador, vamos pedir a sua passkey ao permitir."}
        </p>
      )}
      {error && <p role="alert" className="login-error">{error}</p>}
      <div className="flex gap-3">
        <Button variant="secondary" className="flex-1" disabled={busy !== null} loading={busy === "deny"} onClick={() => void decide("deny")}>Recusar</Button>
        {hasTargets && (
          <Button className="flex-1" disabled={busy !== null || passkeyMissing || access.targets.length === 0} loading={busy === "approve"} onClick={() => void decide("approve")}>
            Permitir acesso
          </Button>
        )}
      </div>
    </div>
  );
}

export function ConnectClaudePage() {
  useMobileViewport();
  const [params] = useSearchParams();
  const requestId = params.get("request") ?? "";
  const [authorization, setAuthorization] = useState<ConnectorAuthorization | null>(null);
  const [error, setError] = useState(requestId ? "" : EXPIRED);
  useEffect(() => {
    document.title = "Conectar o Claude · Claudemar";
    if (!requestId) return;
    api.get<ConnectorAuthorization>(`/connector/authorizations/${encodeURIComponent(requestId)}`)
      .then(setAuthorization)
      .catch((err) => setError(failure(err)));
  }, [requestId]);
  return (
    <div className="login-page">
      <header className="login-header">
        <Brand />
        <ThemeToggle />
      </header>
      <main className="consent-main">
        <section className="login-card" aria-labelledby="consent-title">
          <div className="login-card-rail">
            <span className="status-dot bg-accent" />
            <span>CLAUDEMAR / CONEXÃO</span>
            <Smartphone size={14} />
          </div>
          <div className="login-card-body">
            <h2 id="consent-title">Conectar o Claude</h2>
            {error && <p role="alert" className="login-error">{error}</p>}
            {!error && !authorization && <LoadingState />}
            {authorization && <ConsentForm requestId={requestId} authorization={authorization} />}
          </div>
          <div className="login-card-footer">
            <ShieldCheck size={13} />
            <span>O Claude nunca recebe o seu token de acesso ao painel.</span>
          </div>
        </section>
      </main>
    </div>
  );
}

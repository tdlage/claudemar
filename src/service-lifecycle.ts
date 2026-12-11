import { currentUnit, installShutdownSignals, querySystemd, type ShutdownSignalHandlers, type StopReason } from "./service-signals.js";

const SERVICE_TITLE = "claudemar";
const STOP_REASONS: Record<StopReason, string> = {
  "unit-stopping": "o systemd está parando a unit",
  unsupervised: "este processo não é supervisionado pelo systemd",
  unverified: "o systemd não respondeu à consulta, então o sinal é obedecido por segurança",
};

export interface AppHooks {
  shutdown: () => void;
  reportExternalSignal: (signal: NodeJS.Signals, unit: string, count: number) => void;
}

export interface ProcessIdentity {
  pid: number;
  launcherPid: string | undefined;
  unit: string | null;
}

let app: AppHooks | null = null;

export function registerApp(hooks: AppHooks): void {
  app = hooks;
}

// Antes de o app registrar seus hooks (boot em andamento) não há execução para drenar: uma parada
// legítima encerra na hora e um sinal externo é só registrado.
export function lifecycleHandlers(exit: (code: number) => void): Pick<ShutdownSignalHandlers, "onStop" | "onIgnored"> {
  return {
    onStop: (signals, reason) => {
      console.log(`[signal] ${signals.join(", ")} recebido (${STOP_REASONS[reason]}) — encerrando o serviço`);
      if (app) app.shutdown();
      else exit(0);
    },
    onIgnored: (signal, unit, count) => {
      if (app) {
        app.reportExternalSignal(signal, unit, count);
        return;
      }
      console.warn(`[signal] ${signal} ignorado durante a inicialização: o systemd não está parando ${unit}, então o sinal veio de outro processo do servidor.`);
    },
  };
}

// "ask": systemd anterior ao 248 não exporta SYSTEMD_EXEC_PID, então só ele sabe dizer quem é o MainPID.
export function serviceProcessCheck(identity: ProcessIdentity): "yes" | "no" | "ask" {
  if (identity.pid === 1 || identity.launcherPid === String(identity.pid)) return "yes";
  if (identity.launcherPid || !identity.unit) return "no";
  return "ask";
}

// Só o processo do serviço troca de nome: como "node …/dist/main.js" ele casa com pkill/killall
// genéricos das sessões. Instâncias iniciadas à mão (dev, testes dentro de uma sessão) mantêm a
// linha de comando original para continuarem distinguíveis dele.
function nameServiceProcess(unit: string | null): void {
  const check = serviceProcessCheck({ pid: process.pid, launcherPid: process.env.SYSTEMD_EXEC_PID, unit });
  if (check === "yes") {
    process.title = SERVICE_TITLE;
    return;
  }
  if (check === "no" || !unit) return;
  querySystemd(unit)
    .then((state) => {
      if (state.mainPid === process.pid) process.title = SERVICE_TITLE;
    })
    .catch(() => {});
}

export function startServiceLifecycle(): void {
  const unit = currentUnit();
  nameServiceProcess(unit);
  installShutdownSignals({
    unit,
    pid: process.pid,
    query: querySystemd,
    ...lifecycleHandlers((code) => process.exit(code)),
  });
}

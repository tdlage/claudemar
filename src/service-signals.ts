import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";

const QUERY_TIMEOUT_MS = 5000;
const QUERY_ATTEMPTS = 3;
const QUERY_RETRY_DELAY_MS = 500;
const RUNNING_STATES = new Set(["active", "reloading"]);
const UNMANAGED_SIGNALS: NodeJS.Signals[] = ["SIGTERM", "SIGINT"];
const SUPERVISED_SIGNALS: NodeJS.Signals[] = ["SIGTERM", "SIGINT", "SIGHUP", "SIGQUIT", "SIGUSR2"];

export interface UnitState {
  mainPid: number;
  activeState: string;
}

export type UnitQuery = (unit: string) => Promise<UnitState>;
export type StopReason = "unit-stopping" | "unsupervised" | "unverified";
export type SignalDecision = { action: "ignore" } | { action: "stop"; reason: StopReason };

export interface SignalOrigin {
  unit: string | null;
  pid: number;
  query: UnitQuery;
  retryDelayMs?: number;
}

export interface ShutdownSignalHandlers extends SignalOrigin {
  onStop: (signals: NodeJS.Signals[], reason: StopReason) => void;
  onIgnored: (signal: NodeJS.Signals, unit: string, count: number) => void;
}

export function unitFromCgroup(content: string): string | null {
  for (const line of content.split("\n")) {
    const match = /^\d+:(?:name=systemd)?:(.*)$/.exec(line);
    if (!match) continue;
    const unit = match[1].split("/").reverse().find((segment) => segment.endsWith(".service"));
    if (unit) return unit;
  }
  return null;
}

export function currentUnit(): string | null {
  try {
    return unitFromCgroup(readFileSync("/proc/self/cgroup", "utf-8"));
  } catch {
    return null;
  }
}

export function parseUnitState(output: string): UnitState {
  const properties = new Map<string, string>();
  for (const line of output.split("\n")) {
    const separator = line.indexOf("=");
    if (separator > 0) properties.set(line.slice(0, separator), line.slice(separator + 1).trim());
  }
  const mainPid = Number(properties.get("MainPID"));
  const activeState = properties.get("ActiveState");
  if (!Number.isInteger(mainPid) || !activeState) {
    throw new Error(`Resposta inesperada do systemctl: ${output.trim() || "(vazia)"}`);
  }
  return { mainPid, activeState };
}

export const querySystemd: UnitQuery = (unit) =>
  new Promise((resolve, reject) => {
    execFile("systemctl", ["show", unit, "--property=MainPID,ActiveState"], { timeout: QUERY_TIMEOUT_MS }, (err, stdout) => {
      if (err) {
        reject(err);
        return;
      }
      try {
        resolve(parseUnitState(stdout));
      } catch (parseError) {
        reject(parseError);
      }
    });
  });

async function queryWithRetry(origin: SignalOrigin, unit: string): Promise<UnitState | null> {
  const retryDelayMs = origin.retryDelayMs ?? QUERY_RETRY_DELAY_MS;
  for (let attempt = 1; attempt <= QUERY_ATTEMPTS; attempt++) {
    try {
      return await origin.query(unit);
    } catch {
      if (attempt < QUERY_ATTEMPTS) await new Promise((r) => setTimeout(r, retryDelayMs));
    }
  }
  return null;
}

// Um sinal de término só vale como pedido de parada quando o systemd está de fato parando a
// unit. Com a unit ainda ativa, quem enviou foi outro processo do mesmo usuário (um pkill/kill
// de uma sessão): obedecer derrubaria o serviço inteiro. Sem como verificar, o sinal é obedecido.
export async function decideSignal(origin: SignalOrigin): Promise<SignalDecision> {
  if (!origin.unit) return { action: "stop", reason: "unsupervised" };
  const state = await queryWithRetry(origin, origin.unit);
  if (!state) return { action: "stop", reason: "unverified" };
  if (state.mainPid !== origin.pid) return { action: "stop", reason: "unsupervised" };
  return RUNNING_STATES.has(state.activeState) ? { action: "ignore" } : { action: "stop", reason: "unit-stopping" };
}

// Falha ao reportar não pode interromper o laço de verificação: um SIGTERM do systemd que esteja
// na fila ficaria sem julgamento e a parada seria perdida.
function reportIgnored(handlers: ShutdownSignalHandlers, unit: string, batch: Map<NodeJS.Signals, number>): void {
  for (const [signal, count] of batch) {
    try {
      handlers.onIgnored(signal, unit, count);
    } catch (err) {
      console.error(`[signal] Falha ao reportar ${signal} ignorado:`, err);
    }
  }
}

export function createSignalHandler(handlers: ShutdownSignalHandlers): (signal: NodeJS.Signals) => Promise<void> {
  let waiting = new Map<NodeJS.Signals, number>();
  let verification: Promise<void> | null = null;
  let stopping = false;

  // Um sinal só pode ser julgado por uma consulta iniciada DEPOIS da chegada dele: a resposta de
  // uma consulta já em andamento pode ser anterior ao início da parada, e reaproveitá-la faria o
  // SIGTERM legítimo do systemd ser ignorado.
  async function verify(): Promise<void> {
    while (waiting.size > 0 && !stopping) {
      const batch = waiting;
      waiting = new Map();
      const decision = await decideSignal(handlers);
      if (decision.action === "stop") {
        stopping = true;
        handlers.onStop([...batch.keys()], decision.reason);
        return;
      }
      if (handlers.unit) reportIgnored(handlers, handlers.unit, batch);
    }
  }

  return (signal) => {
    if (stopping) return Promise.resolve();
    waiting.set(signal, (waiting.get(signal) ?? 0) + 1);
    verification ??= verify().finally(() => {
      verification = null;
    });
    return verification;
  };
}

export function installShutdownSignals(handlers: ShutdownSignalHandlers): void {
  const handle = createSignalHandler(handlers);
  for (const signal of handlers.unit ? SUPERVISED_SIGNALS : UNMANAGED_SIGNALS) {
    process.on(signal, (received) => {
      handle(received).catch((err) => console.error(`[signal] Falha ao tratar ${received}:`, err));
    });
  }
}

export function createAlertThrottle(intervalMs: number, now: () => number = Date.now): () => { suppressed: number } | null {
  let lastAt = Number.NEGATIVE_INFINITY;
  let suppressed = 0;

  return () => {
    if (now() - lastAt < intervalMs) {
      suppressed++;
      return null;
    }
    const result = { suppressed };
    lastAt = now();
    suppressed = 0;
    return result;
  };
}

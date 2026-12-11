import { strict as assert } from "node:assert";
import { after, test } from "node:test";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, resolve } from "node:path";
import {
  createAlertThrottle,
  createSignalHandler,
  decideSignal,
  parseUnitState,
  querySystemd,
  unitFromCgroup,
  type UnitState,
} from "../src/service-signals.js";

const workDir = mkdtempSync(resolve(tmpdir(), "claudemar-service-signals-"));
const stateFile = resolve(workDir, "unit-state");
const fakeBin = resolve(workDir, "bin");
const modulePath = resolve(import.meta.dirname, "../src/service-signals.ts");

const originalPath = process.env.PATH ?? "";

after(() => {
  process.env.PATH = originalPath;
  rmSync(workDir, { recursive: true, force: true });
});

function installFakeSystemctl(): void {
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(resolve(fakeBin, "systemctl"), `#!/bin/sh\n[ "$1" = show ] || exit 2\ncat "${stateFile}"\n`);
  chmodSync(resolve(fakeBin, "systemctl"), 0o755);
  process.env.PATH = `${fakeBin}${delimiter}${originalPath}`;
}

function writeUnitState(mainPid: number, activeState: string): void {
  writeFileSync(stateFile, `MainPID=${mainPid}\nActiveState=${activeState}\n`);
}

function scriptedQuery(states: Array<UnitState | Error>): { query: (unit: string) => Promise<UnitState>; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    query: async (unit) => {
      calls.push(unit);
      const next = states.length > 1 ? states.shift()! : states[0];
      if (next instanceof Error) throw next;
      return next;
    },
  };
}

test("unitFromCgroup lê a unit no cgroup v2", () => {
  assert.equal(unitFromCgroup("0::/system.slice/claudemar.service\n"), "claudemar.service");
});

test("unitFromCgroup lê a hierarquia nomeada do systemd no cgroup v1", () => {
  const content = "12:cpu,cpuacct:/system.slice/other.service\n1:name=systemd:/system.slice/claudemar.service\n";
  assert.equal(unitFromCgroup(content), "claudemar.service");
});

test("unitFromCgroup usa a unit mais interna quando há subgrupos e slices", () => {
  assert.equal(unitFromCgroup("0::/system.slice/system-apps.slice/apps@claudemar.service/worker\n"), "apps@claudemar.service");
});

test("unitFromCgroup devolve null fora de um serviço do systemd", () => {
  assert.equal(unitFromCgroup("0::/\n"), null);
  assert.equal(unitFromCgroup("0::/user.slice/user-1000.slice/session-3.scope\n"), null);
  assert.equal(unitFromCgroup(""), null);
});

test("parseUnitState extrai MainPID e ActiveState", () => {
  assert.deepEqual(parseUnitState("MainPID=172230\nActiveState=active\n"), { mainPid: 172230, activeState: "active" });
  assert.deepEqual(parseUnitState("ActiveState=deactivating\nMainPID=7\n"), { mainPid: 7, activeState: "deactivating" });
});

test("parseUnitState rejeita resposta sem as propriedades", () => {
  assert.throws(() => parseUnitState(""), /Resposta inesperada/);
  assert.throws(() => parseUnitState("MainPID=abc\nActiveState=active\n"), /Resposta inesperada/);
  assert.throws(() => parseUnitState("MainPID=10\n"), /Resposta inesperada/);
});

test("sem unit do systemd o sinal é obedecido sem consultar ninguém", async () => {
  const scripted = scriptedQuery([{ mainPid: 10, activeState: "active" }]);
  assert.deepEqual(await decideSignal({ unit: null, pid: 10, query: scripted.query }), { action: "stop", reason: "unsupervised" });
  assert.deepEqual(scripted.calls, []);
});

test("unit ativa com este processo como MainPID: sinal externo é ignorado", async () => {
  for (const activeState of ["active", "reloading"]) {
    const scripted = scriptedQuery([{ mainPid: 10, activeState }]);
    assert.deepEqual(await decideSignal({ unit: "claudemar.service", pid: 10, query: scripted.query }), { action: "ignore" });
    assert.deepEqual(scripted.calls, ["claudemar.service"]);
  }
});

test("unit sendo parada pelo systemd: sinal é obedecido", async () => {
  for (const activeState of ["deactivating", "inactive", "failed", "activating"]) {
    const scripted = scriptedQuery([{ mainPid: 10, activeState }]);
    assert.deepEqual(await decideSignal({ unit: "claudemar.service", pid: 10, query: scripted.query }), { action: "stop", reason: "unit-stopping" });
  }
});

test("processo que não é o MainPID da unit obedece o sinal", async () => {
  const scripted = scriptedQuery([{ mainPid: 999, activeState: "active" }]);
  assert.deepEqual(await decideSignal({ unit: "claudemar.service", pid: 10, query: scripted.query }), { action: "stop", reason: "unsupervised" });
});

test("consulta que falha é repetida e, sem resposta, o sinal é obedecido", async () => {
  const scripted = scriptedQuery([new Error("dbus indisponível")]);
  assert.deepEqual(await decideSignal({ unit: "claudemar.service", pid: 10, query: scripted.query, retryDelayMs: 1 }), { action: "stop", reason: "unverified" });
  assert.equal(scripted.calls.length, 3);
});

test("falha transitória na consulta não derruba o serviço", async () => {
  const scripted = scriptedQuery([new Error("timeout"), { mainPid: 10, activeState: "active" }]);
  assert.deepEqual(await decideSignal({ unit: "claudemar.service", pid: 10, query: scripted.query, retryDelayMs: 1 }), { action: "ignore" });
  assert.equal(scripted.calls.length, 2);
});

interface Recorder {
  ignored: string[];
  stopped: string[];
  handle: (signal: NodeJS.Signals) => Promise<void>;
}

function recordingHandler(query: (unit: string) => Promise<UnitState>): Recorder {
  const ignored: string[] = [];
  const stopped: string[] = [];
  const handle = createSignalHandler({
    unit: "claudemar.service",
    pid: 10,
    query,
    onStop: (signals, reason) => stopped.push(`${signals.join("+")}:${reason}`),
    onIgnored: (signal, unit, count) => ignored.push(`${signal}x${count}@${unit}`),
  });
  return { ignored, stopped, handle };
}

test("sinais que chegam durante uma consulta são agrupados na consulta seguinte", async () => {
  const scripted = scriptedQuery([{ mainPid: 10, activeState: "active" }]);
  const recorder = recordingHandler(scripted.query);

  await Promise.all([recorder.handle("SIGTERM"), recorder.handle("SIGTERM"), recorder.handle("SIGTERM"), recorder.handle("SIGHUP")]);
  assert.equal(scripted.calls.length, 2);
  assert.deepEqual(recorder.ignored, ["SIGTERMx1@claudemar.service", "SIGTERMx2@claudemar.service", "SIGHUPx1@claudemar.service"]);
  assert.deepEqual(recorder.stopped, []);

  await recorder.handle("SIGINT");
  assert.equal(scripted.calls.length, 3);
});

test("parada do systemd que chega durante a verificação de um sinal externo não herda o veredito antigo", async () => {
  const answers: Array<(state: UnitState) => void> = [];
  const recorder = recordingHandler(() => new Promise((answer) => answers.push(answer)));

  const external = recorder.handle("SIGTERM");
  assert.equal(answers.length, 1);
  const fromSystemd = recorder.handle("SIGTERM");
  assert.equal(answers.length, 1);

  answers[0]({ mainPid: 10, activeState: "active" });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(recorder.ignored, ["SIGTERMx1@claudemar.service"]);
  assert.equal(answers.length, 2);

  answers[1]({ mainPid: 10, activeState: "deactivating" });
  await Promise.all([external, fromSystemd]);
  assert.deepEqual(recorder.stopped, ["SIGTERM:unit-stopping"]);
  assert.deepEqual(recorder.ignored, ["SIGTERMx1@claudemar.service"]);
});

test("falha ao reportar um sinal ignorado não impede a parada do systemd que estava na fila", async () => {
  const answers: Array<(state: UnitState) => void> = [];
  const stopped: string[] = [];
  const handle = createSignalHandler({
    unit: "claudemar.service",
    pid: 10,
    query: () => new Promise((answer) => answers.push(answer)),
    onStop: (signals, reason) => stopped.push(`${signals.join("+")}:${reason}`),
    onIgnored: () => {
      throw new Error("telegram fora do ar");
    },
  });

  const external = handle("SIGTERM");
  const fromSystemd = handle("SIGTERM");
  answers[0]({ mainPid: 10, activeState: "active" });
  await new Promise((r) => setImmediate(r));
  assert.equal(answers.length, 2);
  answers[1]({ mainPid: 10, activeState: "deactivating" });
  await Promise.all([external, fromSystemd]);

  assert.deepEqual(stopped, ["SIGTERM:unit-stopping"]);
});

test("depois de um sinal externo ignorado, a parada do systemd ainda é obedecida uma única vez", async () => {
  const scripted = scriptedQuery([{ mainPid: 10, activeState: "active" }, { mainPid: 10, activeState: "deactivating" }]);
  const recorder = recordingHandler(scripted.query);

  await recorder.handle("SIGTERM");
  await Promise.all([recorder.handle("SIGHUP"), recorder.handle("SIGTERM")]);
  await recorder.handle("SIGTERM");

  assert.deepEqual(recorder.ignored, ["SIGTERMx1@claudemar.service"]);
  assert.deepEqual(recorder.stopped, ["SIGHUP:unit-stopping"]);
  assert.equal(scripted.calls.length, 2);
});

test("createAlertThrottle libera o primeiro aviso e conta os suprimidos no intervalo", () => {
  let now = 1_000_000;
  const throttle = createAlertThrottle(60_000, () => now);
  assert.deepEqual(throttle(), { suppressed: 0 });
  now += 10_000;
  assert.equal(throttle(), null);
  assert.equal(throttle(), null);
  now += 60_000;
  assert.deepEqual(throttle(), { suppressed: 2 });
  assert.deepEqual(createAlertThrottle(60_000, () => now)(), { suppressed: 0 });
});

test("querySystemd executa o systemctl e interpreta a resposta", async () => {
  installFakeSystemctl();
  writeUnitState(4242, "deactivating");
  assert.deepEqual(await querySystemd("claudemar.service"), { mainPid: 4242, activeState: "deactivating" });
  writeFileSync(stateFile, "sem propriedades\n");
  await assert.rejects(querySystemd("claudemar.service"), /Resposta inesperada/);
});

interface GuardedProcess {
  child: ChildProcess;
  events: string[];
  waitFor: (event: string) => Promise<void>;
  exited: Promise<number | null>;
}

function startGuardedProcess(): Promise<GuardedProcess> {
  const script = `
    const { installShutdownSignals, querySystemd } = await import(${JSON.stringify(modulePath)});
    installShutdownSignals({
      unit: "claudemar.service",
      pid: process.pid,
      query: querySystemd,
      onStop: (signals, reason) => { console.log("stop:" + signals.join("+") + ":" + reason); process.exit(0); },
      onIgnored: (signal) => console.log("ignored:" + signal),
    });
    setInterval(() => {}, 1000);
    console.log("ready");
  `;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: resolve(import.meta.dirname, ".."),
    stdio: ["ignore", "pipe", "inherit"],
  });
  const events: string[] = [];
  const waiters: Array<{ event: string; resolve: () => void }> = [];
  let buffer = "";
  child.stdout!.on("data", (chunk: Buffer) => {
    buffer += chunk.toString();
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      events.push(line);
      for (const waiter of waiters.filter((w) => w.event === line)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve();
      }
    }
  });
  const exited = new Promise<number | null>((done) => child.on("exit", (code) => done(code)));
  const waitFor = (event: string) => new Promise<void>((done, fail) => {
    const timer = setTimeout(() => fail(new Error(`evento "${event}" não chegou; eventos: ${events.join(", ")}`)), 15_000);
    waiters.push({ event, resolve: () => { clearTimeout(timer); done(); } });
  });
  const guarded = { child, events, waitFor, exited };
  return waitFor("ready").then(() => guarded);
}

test("processo real: sinais externos não derrubam o serviço e a parada do systemd encerra", async () => {
  installFakeSystemctl();
  writeUnitState(0, "active");
  const guarded = await startGuardedProcess();
  try {
    const pid = guarded.child.pid!;
    writeUnitState(pid, "active");

    for (const signal of ["SIGTERM", "SIGINT", "SIGHUP", "SIGQUIT", "SIGUSR2"] as const) {
      const ignored = guarded.waitFor(`ignored:${signal}`);
      process.kill(pid, signal);
      await ignored;
    }
    assert.equal(guarded.child.exitCode, null);
    assert.equal(guarded.child.signalCode, null);

    writeUnitState(pid, "deactivating");
    process.kill(pid, "SIGTERM");
    assert.equal(await guarded.exited, 0);
    assert.equal(guarded.events.at(-1), "stop:SIGTERM:unit-stopping");
  } finally {
    guarded.child.kill("SIGKILL");
  }
});

test("processo real fora do systemd: SIGTERM encerra normalmente", async () => {
  installFakeSystemctl();
  writeUnitState(1, "active");
  const guarded = await startGuardedProcess();
  try {
    process.kill(guarded.child.pid!, "SIGTERM");
    assert.equal(await guarded.exited, 0);
    assert.equal(guarded.events.at(-1), "stop:SIGTERM:unsupervised");
  } finally {
    guarded.child.kill("SIGKILL");
  }
});

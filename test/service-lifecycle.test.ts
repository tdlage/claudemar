import { strict as assert } from "node:assert";
import { test } from "node:test";
import { lifecycleHandlers, registerApp, serviceProcessCheck } from "../src/service-lifecycle.js";

test("só o processo iniciado pelo systemd (ou o init de um container) é identificado como o serviço", () => {
  assert.equal(serviceProcessCheck({ pid: 172230, launcherPid: "172230", unit: "claudemar.service" }), "yes");
  assert.equal(serviceProcessCheck({ pid: 1, launcherPid: undefined, unit: null }), "yes");
});

test("instância iniciada à mão dentro de uma sessão herda o SYSTEMD_EXEC_PID do serviço e não se passa por ele", () => {
  assert.equal(serviceProcessCheck({ pid: 180001, launcherPid: "172230", unit: "claudemar.service" }), "no");
});

test("sem systemd não há serviço a identificar; em systemd antigo a resposta vem da consulta", () => {
  assert.equal(serviceProcessCheck({ pid: 4000, launcherPid: undefined, unit: null }), "no");
  assert.equal(serviceProcessCheck({ pid: 4000, launcherPid: undefined, unit: "claudemar.service" }), "ask");
});

test("durante o boot a parada legítima encerra na hora e o sinal externo não derruba o processo", () => {
  const exits: number[] = [];
  const handlers = lifecycleHandlers((code) => exits.push(code));

  handlers.onIgnored("SIGTERM", "claudemar.service", 1);
  assert.deepEqual(exits, []);

  handlers.onStop(["SIGTERM"], "unit-stopping");
  assert.deepEqual(exits, [0]);
});

test("com o app registrado a parada vira desligamento gracioso e o sinal externo é reportado ao app", () => {
  const exits: number[] = [];
  const calls: string[] = [];
  const handlers = lifecycleHandlers((code) => exits.push(code));
  registerApp({
    shutdown: () => calls.push("shutdown"),
    reportExternalSignal: (signal, unit, count) => calls.push(`${signal}x${count}@${unit}`),
  });

  handlers.onIgnored("SIGHUP", "claudemar.service", 3);
  handlers.onStop(["SIGTERM"], "unit-stopping");

  assert.deepEqual(calls, ["SIGHUPx3@claudemar.service", "shutdown"]);
  assert.deepEqual(exits, []);
});

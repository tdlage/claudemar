import { startServiceLifecycle } from "./service-lifecycle.js";

// Este arquivo fica mínimo de propósito: o nome do processo e os handlers de sinal precisam valer
// antes de o app carregar (segundos de imports), senão nesse intervalo o serviço ainda casa com
// pkill/killall genéricos das sessões e morre com qualquer SIGTERM.
startServiceLifecycle();

await import("./app.js");

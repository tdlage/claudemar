import { executionManager } from "./execution-manager.js";
import { processQueueItem } from "./processor.js";
import { commandQueue } from "./queue.js";

const draining = new Set<string>();

/** Começa o próximo pedido do alvo, se ele estiver livre. Com reinício pendente a fila fica retida (persistida) até o serviço voltar. */
export async function drainTargetQueue(targetType: string, targetName: string): Promise<void> {
  const key = commandQueue.targetKey(targetType, targetName);
  if (draining.has(key) || executionManager.isDraining() || executionManager.isTargetActive(targetType, targetName)) return;
  draining.add(key);
  try {
    const next = await commandQueue.dequeue(key);
    if (!next) return;
    commandQueue.emit("queue:processing", next);
    processQueueItem(next);
  } catch (err) {
    console.error(`[queue] falha ao iniciar o próximo pedido de ${key}:`, err);
  } finally {
    draining.delete(key);
  }
}

export async function drainAllQueues(): Promise<void> {
  const targets = new Map(commandQueue.getAll().map((item) => [commandQueue.targetKey(item.targetType, item.targetName), item]));
  await Promise.all([...targets.values()].map((item) => drainTargetQueue(item.targetType, item.targetName)));
}

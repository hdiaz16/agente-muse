import type { Provider } from "./provider.ts";
import { Agent, type Approver, type AgentEvent } from "./loop.ts";
import { buildRegistry } from "./registry.ts";
import { Scheduler } from "./scheduler.ts";
import { HookWatcher } from "./hooks.ts";
import { runProactiveCheck } from "./proactive.ts";
import type { FetchFn } from "./web.ts";

// Ensamblado completo del agente principal + trabajo en fondo
// (scheduler, hooks, proactividad). Lo comparten CLI y servidor web.
export interface App {
  agent: Agent;
  scheduler: Scheduler;
  hooks: HookWatcher;
  startBackground(intervalMs?: number): void;
  stopBackground(): void;
  backgroundTick(now?: Date): Promise<string[]>;
}

export async function createApp(opts: {
  provider: Provider;
  providerFactory?: () => Provider;
  approve: Approver;
  fetchFn?: FetchFn;
  onEvent?: (event: AgentEvent) => void;
  onProactive?: (messages: string[]) => void;
}): Promise<App> {
  const scheduler = new Scheduler();
  const hooks = new HookWatcher(undefined, opts.fetchFn);
  await Promise.all([scheduler.load(), hooks.load()]);

  let agent: Agent;
  const registry = buildRegistry({
    fetchFn: opts.fetchFn,
    scheduler,
    hooks,
    delegate: {
      depth: 0,
      parent: () => agent,
      providerFactory: opts.providerFactory ?? (() => opts.provider),
      approve: opts.approve,
      registryDeps: { fetchFn: opts.fetchFn, scheduler, hooks },
    },
  });
  agent = new Agent(opts.provider, registry, opts.approve, { onEvent: opts.onEvent });

  let timer: ReturnType<typeof setInterval> | undefined;

  // Una pasada de fondo: tareas vencidas, hooks que cambiaron, proactividad.
  // Todo llega al agente como handoff; lo proactivo también se notifica fuera.
  async function backgroundTick(now = new Date()): Promise<string[]> {
    const notices: string[] = [];

    const ran = await scheduler.tick(now, job =>
      agent.turn(`[Tarea programada: ${job.name}] ${job.instructions}`),
    );
    for (const { job, result } of ran) {
      notices.push(`Tarea "${job.name}" corrió: ${result.slice(0, 200)}`);
    }

    const changed = await hooks.check(now);
    for (const hook of changed) {
      agent.enqueueHandoff(`[Hook] Cambió ${hook.kind} ${hook.target}. Revisa y avisa si importa.`);
      notices.push(`Hook: cambió ${hook.target}`);
    }

    const { toSend } = await runProactiveCheck(now);
    if (toSend.length) {
      const messages = toSend.map(i => `Recordatorio: ${i.text}`);
      opts.onProactive?.(messages);
      notices.push(...messages);
    }
    return notices;
  }

  return {
    agent,
    scheduler,
    hooks,
    backgroundTick,
    startBackground(intervalMs = 60_000) {
      timer = setInterval(() => {
        backgroundTick().catch(e => console.error("fondo:", e.message));
      }, intervalMs);
    },
    stopBackground() {
      if (timer) clearInterval(timer);
    },
  };
}

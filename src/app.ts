import type { Provider } from "./provider.ts";
import { Agent, type Approver, type AgentEvent } from "./loop.ts";
import { buildRegistry } from "./registry.ts";
import { Scheduler } from "./scheduler.ts";
import { HookWatcher } from "./hooks.ts";
import { runProactiveCheck } from "./proactive.ts";
import type { FetchFn } from "./web.ts";
import { permissions } from "./security/permissions.ts";
import { JobLedger, notify, backupHome } from "./infra.ts";
import { consolidateDay } from "./memory-auto.ts";
import { todayStamp } from "./memory.ts";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { HOME } from "./tools.ts";

// Ensamblado completo del agente principal + trabajo en fondo
// (scheduler, hooks, proactividad, consolidación, respaldos, notificaciones).
// Lo comparten CLI y servidor web.
export interface App {
  agent: Agent;
  scheduler: Scheduler;
  hooks: HookWatcher;
  ledger: JobLedger;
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
  const ledger = new JobLedger();
  await Promise.all([scheduler.load(), hooks.load(), permissions.load()]);
  // Capa 5: trabajos huérfanos de un reinicio quedan marcados y avisados.
  const interrupted = await ledger.load();

  let agent: Agent;
  const registry = buildRegistry({
    fetchFn: opts.fetchFn,
    scheduler,
    hooks,
    provider: opts.provider,
    ledger,
    delegate: {
      depth: 0,
      parent: () => agent,
      providerFactory: opts.providerFactory ?? (() => opts.provider),
      approve: opts.approve,
      permissionEngine: permissions,
      registryDeps: { fetchFn: opts.fetchFn, scheduler, hooks, provider: opts.provider },
    },
  });
  agent = new Agent(opts.provider, registry, opts.approve, { onEvent: opts.onEvent });
  for (const job of interrupted) {
    agent.enqueueHandoff(
      `[Reinicio] El trabajo "${job.name}" (${job.id}) quedó interrumpido; revisa si hay que reanudarlo.`,
    );
  }

  let timer: ReturnType<typeof setInterval> | undefined;

  // Una vez al día: consolidación de memoria (capa 3) y respaldo (capa 5).
  async function dailyMaintenance(now: Date): Promise<string[]> {
    const marker = join(HOME, "maintenance.json");
    const raw = await readFile(marker, "utf8").catch(() => "{}");
    const state = JSON.parse(raw);
    const today = todayStamp(now);
    if (state.lastDate === today) return [];
    const notices: string[] = [];
    const report = await consolidateDay(today, opts.provider).catch(() => null);
    if (report) notices.push(`Consolidación ${today}: ${report.promoted.length} promovidos`);
    await backupHome().catch(() => null);
    notices.push(`Respaldo diario del home creado`);
    await mkdir(HOME, { recursive: true });
    await writeFile(marker, JSON.stringify({ lastDate: today }));
    return notices;
  }

  // Una pasada de fondo: tareas vencidas, hooks que cambiaron, proactividad.
  // Todo llega al agente como handoff; lo proactivo también se notifica fuera
  // (webhook/correo, capa 5, respetando la ventana horaria).
  async function backgroundTick(now = new Date()): Promise<string[]> {
    const notices: string[] = [];

    const ran = await scheduler.tick(now, async job => {
      await ledger.begin(job.id, job.name);
      try {
        const result = await agent.turn(`[Tarea programada: ${job.name}] ${job.instructions}`);
        await ledger.finish(job.id, true, result);
        return result;
      } catch (e: any) {
        await ledger.finish(job.id, false, e.message);
        throw e;
      }
    });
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
      await notify("Agente personal", messages.join("\n"), {
        now,
        fetchFn: opts.fetchFn,
      }).catch(() => {});
      notices.push(...messages);
    }

    notices.push(...(await dailyMaintenance(now).catch(() => [])));
    return notices;
  }

  return {
    agent,
    scheduler,
    hooks,
    ledger,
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

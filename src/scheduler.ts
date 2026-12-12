import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { HOME, type Namespace } from "./tools.ts";

// Tareas programadas persistidas en home/cron.json.
// Cadencia: cada X minutos (everyMinutes) u hora fija diaria (atTime "HH:MM").
// Condición de término: stopWhen "una vez" desactiva tras la primera corrida;
// si el resultado contiene el texto de stopWhen, también se desactiva.
export interface CronJob {
  id: string;
  name: string;
  instructions: string;
  everyMinutes?: number;
  atTime?: string;
  stopWhen?: string;
  enabled: boolean;
  lastRun?: string;
  runs: { at: string; result: string }[];
}

export type JobRunner = (job: CronJob) => Promise<string>;

export class Scheduler {
  private file: string;
  jobs: CronJob[] = [];

  constructor(file = join(HOME, "cron.json")) {
    this.file = file;
  }

  async load(): Promise<void> {
    const raw = await readFile(this.file, "utf8").catch(() => '{"jobs":[]}');
    this.jobs = JSON.parse(raw).jobs ?? [];
  }

  async save(): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    await writeFile(this.file, JSON.stringify({ jobs: this.jobs }, null, 2));
  }

  async create(job: Omit<CronJob, "id" | "enabled" | "runs">): Promise<CronJob> {
    const full: CronJob = {
      ...job,
      id: `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      enabled: true,
      runs: [],
    };
    this.jobs.push(full);
    await this.save();
    return full;
  }

  async remove(id: string): Promise<boolean> {
    const before = this.jobs.length;
    this.jobs = this.jobs.filter(j => j.id !== id);
    if (this.jobs.length !== before) await this.save();
    return this.jobs.length !== before;
  }

  isDue(job: CronJob, now: Date): boolean {
    if (!job.enabled) return false;
    if (job.everyMinutes) {
      if (!job.lastRun) return true;
      return now.getTime() - new Date(job.lastRun).getTime() >= job.everyMinutes * 60_000;
    }
    if (job.atTime) {
      const [h, m] = job.atTime.split(":").map(Number);
      const local = new Date(now.toLocaleString("en-US", { timeZone: "America/Mexico_City" }));
      const pastTime = local.getHours() > h || (local.getHours() === h && local.getMinutes() >= m);
      if (!pastTime) return false;
      // Una vez al día: si ya corrió hoy (hora local), no repetir.
      if (!job.lastRun) return true;
      const lastLocal = new Date(job.lastRun).toLocaleDateString("en-CA", {
        timeZone: "America/Mexico_City",
      });
      const todayLocal = now.toLocaleDateString("en-CA", { timeZone: "America/Mexico_City" });
      return lastLocal !== todayLocal;
    }
    return false;
  }

  // Corre los trabajos vencidos; devuelve los que corrieron con su resultado.
  async tick(now: Date, runner: JobRunner): Promise<{ job: CronJob; result: string }[]> {
    const ran: { job: CronJob; result: string }[] = [];
    for (const job of this.jobs) {
      if (!this.isDue(job, now)) continue;
      const result = await runner(job).catch(e => `ERROR: ${e.message}`);
      job.lastRun = now.toISOString();
      job.runs.push({ at: job.lastRun, result: result.slice(0, 500) });
      if (job.stopWhen === "una vez" || (job.stopWhen && result.includes(job.stopWhen))) {
        job.enabled = false;
      }
      ran.push({ job, result });
    }
    if (ran.length) await this.save();
    return ran;
  }
}

export function scheduleNamespace(scheduler: Scheduler): Namespace {
  return {
    name: "schedule",
    description: "Tareas programadas: listar, crear y borrar (home/cron.json)",
    tools: [
      {
        name: "schedule_list",
        description: "Lista las tareas programadas con su estado y última corrida",
        parameters: { type: "object", properties: {} },
        run: async () =>
          scheduler.jobs.length
            ? scheduler.jobs
                .map(j =>
                  `${j.id} | ${j.name} | ${j.enabled ? "activa" : "inactiva"} | ` +
                  `${j.everyMinutes ? `cada ${j.everyMinutes} min` : `a las ${j.atTime}`} | ` +
                  `última: ${j.lastRun ?? "nunca"} | corridas: ${j.runs.length}`)
                .join("\n")
            : "(sin tareas programadas)",
      },
      {
        name: "schedule_create",
        description: "Crea una tarea programada (everyMinutes o atTime HH:MM, stopWhen opcional)",
        consequential: true,
        parameters: {
          type: "object",
          properties: {
            name: { type: "string" },
            instructions: { type: "string" },
            everyMinutes: { type: "number" },
            atTime: { type: "string" },
            stopWhen: { type: "string" },
          },
          required: ["name", "instructions"],
        },
        run: async args => {
          const job = await scheduler.create(args as any);
          return `Tarea creada: ${job.id} (${job.name})`;
        },
      },
      {
        name: "schedule_delete",
        description: "Borra una tarea programada por id",
        consequential: true,
        parameters: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
        run: async ({ id }) =>
          (await scheduler.remove(id)) ? `Tarea ${id} borrada.` : `No existe la tarea ${id}.`,
      },
    ],
  };
}

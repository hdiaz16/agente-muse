// Infraestructura persistente (capa 5): supervisor con reinicio automático,
// reanudación de trabajos tras reinicio, notificaciones webhook/correo con
// ventana horaria, y respaldos del home con rotación.
import { spawn, type ChildProcess } from "node:child_process";
import { readFile, writeFile, mkdir, readdir, rm, stat } from "node:fs/promises";
import { join, dirname } from "node:path";
import { HOME, type Namespace } from "./tools.ts";
import { quietWindow, withinWindow } from "./proactive.ts";
import { mailConfigFromEnv, smtpSend } from "./connectors/mail.ts";

// --- Supervisor ----------------------------------------------------------
// Relanza el proceso hijo si muere, con espera creciente y tope de reinicios
// por ventana para no entrar en bucle infinito.
export interface SupervisorOptions {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  maxRestarts?: number; // por ventana de 5 minutos
  baseDelayMs?: number;
  onRestart?: (count: number, code: number | null) => void;
}

export class Supervisor {
  restarts = 0;
  private child: ChildProcess | null = null;
  private stopped = false;
  private restartTimes: number[] = [];

  constructor(private opts: SupervisorOptions) {}

  start(): void {
    this.stopped = false;
    this.launch();
  }

  private launch(): void {
    this.child = spawn(this.opts.command, this.opts.args ?? [], {
      env: { ...process.env, ...(this.opts.env ?? {}) },
      stdio: "inherit",
    });
    this.child.on("exit", code => {
      if (this.stopped) return;
      const now = Date.now();
      this.restartTimes = this.restartTimes.filter(t => now - t < 5 * 60_000);
      if (this.restartTimes.length >= (this.opts.maxRestarts ?? 10)) {
        console.error("Supervisor: tope de reinicios alcanzado, no relanzo.");
        return;
      }
      this.restartTimes.push(now);
      this.restarts++;
      this.opts.onRestart?.(this.restarts, code);
      const delay = Math.min(
        (this.opts.baseDelayMs ?? 1_000) * 2 ** Math.min(this.restarts - 1, 5),
        30_000,
      );
      setTimeout(() => {
        if (!this.stopped) this.launch();
      }, delay);
    });
  }

  stop(): void {
    this.stopped = true;
    this.child?.kill();
    this.child = null;
  }
}

// --- Reanudación de trabajos ---------------------------------------------
// Estado de trabajos en disco: si el proceso muere a mitad, al arrancar se
// detectan los "running" huérfanos y se marcan para reanudar/reintentar.
export interface JobState {
  id: string;
  name: string;
  status: "running" | "done" | "failed" | "interrupted";
  startedAt: string;
  finishedAt?: string;
  detail?: string;
}

export class JobLedger {
  private jobs: JobState[] = [];
  constructor(private file = join(HOME, "jobs-state.json")) {}

  async load(): Promise<JobState[]> {
    const raw = await readFile(this.file, "utf8").catch(() => '{"jobs":[]}');
    this.jobs = JSON.parse(raw).jobs ?? [];
    // Huérfanos de un reinicio: estaban corriendo y el proceso murió.
    const interrupted = this.jobs.filter(j => j.status === "running");
    for (const job of interrupted) job.status = "interrupted";
    if (interrupted.length) await this.save();
    return interrupted;
  }

  private async save(): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    await writeFile(this.file, JSON.stringify({ jobs: this.jobs }, null, 2));
  }

  async begin(id: string, name: string): Promise<void> {
    this.jobs.push({ id, name, status: "running", startedAt: new Date().toISOString() });
    await this.save();
  }

  async finish(id: string, ok: boolean, detail?: string): Promise<void> {
    const job = [...this.jobs].reverse().find(j => j.id === id && j.status === "running");
    if (job) {
      job.status = ok ? "done" : "failed";
      job.finishedAt = new Date().toISOString();
      job.detail = detail?.slice(0, 300);
      await this.save();
    }
  }

  list(): JobState[] {
    return [...this.jobs];
  }
}

// --- Notificaciones --------------------------------------------------------
// Webhook (AGENT_NOTIFY_WEBHOOK) y/o correo (AGENT_NOTIFY_EMAIL vía SMTP).
// Respeta la ventana horaria de PROACTIVE_PREFERENCES.md salvo urgent=true.
export interface NotifyResult {
  sent: string[];
  skipped?: string;
}

export async function notify(
  title: string,
  body: string,
  opts: { urgent?: boolean; now?: Date; fetchFn?: typeof fetch } = {},
): Promise<NotifyResult> {
  const now = opts.now ?? new Date();
  if (!opts.urgent && !withinWindow(now, await quietWindow())) {
    return { sent: [], skipped: "fuera de ventana horaria" };
  }
  const sent: string[] = [];
  const webhook = process.env.AGENT_NOTIFY_WEBHOOK;
  if (webhook) {
    const fetchFn = opts.fetchFn ?? fetch;
    const res = await fetchFn(webhook, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title, body, at: now.toISOString() }),
    });
    if (!res.ok) throw new Error(`Webhook de notificación ${res.status}`);
    sent.push("webhook");
  }
  const email = process.env.AGENT_NOTIFY_EMAIL;
  if (email) {
    await smtpSend(await mailConfigFromEnv(), { to: email, subject: title, body });
    sent.push("correo");
  }
  return { sent, skipped: sent.length ? undefined : "sin canal configurado" };
}

// --- Respaldos con rotación ------------------------------------------------
// Copia el home a home/backups/AAAA-MM-DD-HHmmss/ (sin respaldos previos ni
// perfil del navegador) y conserva los N más recientes.
export async function backupHome(keep = 7, now = new Date()): Promise<string> {
  const stamp = now.toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const dest = join(HOME, "backups", stamp);
  await mkdir(dest, { recursive: true });
  const skip = new Set(["backups", "browser-profile"]);
  const copy = async (src: string, dst: string): Promise<void> => {
    for (const entry of await readdir(src, { withFileTypes: true }).catch(() => [])) {
      if (skip.has(entry.name)) continue;
      const from = join(src, entry.name);
      const to = join(dst, entry.name);
      if (entry.isDirectory()) {
        await mkdir(to, { recursive: true });
        await copy(from, to);
      } else if (entry.isFile()) {
        await writeFile(to, await readFile(from));
      }
    }
  };
  await copy(HOME, dest);
  // Rotación: fuera los más viejos.
  const backupsDir = join(HOME, "backups");
  const names = (await readdir(backupsDir)).sort();
  for (const old of names.slice(0, Math.max(0, names.length - keep))) {
    await rm(join(backupsDir, old), { recursive: true, force: true });
  }
  return dest;
}

export async function backupStatus(): Promise<string> {
  const dir = join(HOME, "backups");
  const names = (await readdir(dir).catch(() => [] as string[])).sort();
  if (!names.length) return "(sin respaldos)";
  const lines: string[] = [];
  for (const name of names) {
    const s = await stat(join(dir, name)).catch(() => null);
    lines.push(`${name} (${s?.mtime.toISOString() ?? "?"})`);
  }
  return lines.join("\n");
}

export function infraNamespace(ledger: JobLedger = new JobLedger()): Namespace {
  return {
    name: "infra",
    description: "Infraestructura: estado de trabajos, respaldos, notificaciones",
    tools: [
      {
        name: "jobs_status",
        description: "Estado de trabajos en fondo (incluye interrumpidos por reinicio)",
        parameters: { type: "object", properties: {} },
        run: async () => {
          await ledger.load();
          const jobs = ledger.list();
          return jobs.length
            ? jobs.slice(-20).map(j => `${j.id} ${j.name}: ${j.status}`).join("\n")
            : "(sin trabajos registrados)";
        },
      },
      {
        name: "backup_now",
        description: "Respalda el home ahora, con rotación (conserva 7)",
        consequential: true,
        parameters: { type: "object", properties: {} },
        run: async () => `Respaldo creado en ${await backupHome()}`,
      },
      {
        name: "backup_status",
        description: "Lista los respaldos del home",
        parameters: { type: "object", properties: {} },
        run: async () => backupStatus(),
      },
      {
        name: "notify_user",
        description: "Notifica al usuario por webhook/correo respetando la ventana horaria",
        consequential: true,
        parameters: {
          type: "object",
          properties: {
            title: { type: "string" },
            body: { type: "string" },
            urgent: { type: "boolean" },
          },
          required: ["title", "body"],
        },
        run: async ({ title, body, urgent }) => {
          const r = await notify(title, body, { urgent: Boolean(urgent) });
          return r.sent.length
            ? `Notificado por: ${r.sent.join(", ")}`
            : `No notificado: ${r.skipped}`;
        },
      },
    ],
  };
}

// Entrada del supervisor: `bun run src/infra.ts` relanza el servidor web.
if (import.meta.main) {
  const supervisor = new Supervisor({
    command: process.execPath,
    args: [join(import.meta.dir, "server.ts")],
    onRestart: (count, code) =>
      console.error(`Supervisor: servidor cayó (código ${code}), reinicio ${count}`),
  });
  supervisor.start();
  console.log("Supervisor activo: el agente se reinicia solo si cae.");
}

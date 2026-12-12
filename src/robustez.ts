// Ronda A — robustez del núcleo: idempotencia persistente, límites de
// gasto/tokens y registro estructurado JSON lines.
//
// Diseño honesto: "exactamente una vez" es imposible si el proceso muere
// entre el efecto (enviar el correo) y registrar que terminó. Por eso el
// registro guarda primero la intención ("pending") ANTES del efecto y el
// resultado ("done") después, con escritura atómica (tmp + rename):
//  - clave "done"    -> se devuelve el resultado guardado, sin repetir.
//  - clave "pending" -> el efecto pudo o no haber ocurrido: por defecto
//    NO se repite (falla cerrado con error claro); quien llama puede dar
//    un `reconcile` que verifique en el destino si el efecto ya ocurrió
//    (p. ej. buscar el correo enviado) y devuelva su resultado, o
//    `undefined` si no ocurrió y entonces sí se ejecuta.
// Todo vive en disco bajo AGENT_HOME, así que sobrevive reinicios.
// Límite conocido: un solo proceso a la vez (sin lock entre procesos);
// dentro del proceso las claves se serializan con mutex por clave.
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { HOME, type Namespace } from "./tools.ts";
import { redactSecrets } from "./security/redact.ts";

// Escritura atómica: si falla a mitad, el archivo anterior queda intacto.
export async function writeFileAtomic(file: string, content: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  await writeFile(tmp, content, { mode: 0o600 });
  await rename(tmp, file);
}

async function readJson<T>(file: string, fallback: T): Promise<T> {
  const raw = await readFile(file, "utf8").catch((e: any) => {
    if (e?.code === "ENOENT") return null;
    throw e;
  });
  if (raw === null) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    // No se sobrescribe un archivo corrupto: se avisa y queda para revisión.
    throw new Error(`Archivo de estado corrupto (no se tocó): ${file}`);
  }
}

// ---------------------------------------------------------------------------
// Idempotencia persistente (home/idempotency.json)
// ---------------------------------------------------------------------------

export interface IdempotencyEntry {
  key: string;
  action?: string;
  status: "pending" | "done";
  result?: unknown;
  createdAt: string;
  completedAt?: string;
  attempts: number;
}

export class IdempotencyPendingError extends Error {
  constructor(public key: string, public since: string) {
    super(
      `Acción con clave de idempotencia "${key}" quedó pendiente desde ${since} ` +
        `(posible caída a mitad). No se repite para no duplicar el efecto; ` +
        `verifica en el destino y reconcilia o borra la clave.`,
    );
    this.name = "IdempotencyPendingError";
  }
}

export interface ExecuteOptions<T> {
  action?: string;
  // Si la clave quedó "pending": devuelve el resultado si el efecto ya
  // ocurrió, o undefined si no ocurrió (entonces se ejecuta ahora).
  reconcile?: () => Promise<T | undefined>;
  // "fail" (defecto, no duplica) o "rerun" (repite asumiendo el riesgo).
  onPending?: "fail" | "rerun";
}

export class IdempotencyStore {
  readonly file: string;
  private entries: Record<string, IdempotencyEntry> | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private keyChains = new Map<string, Promise<unknown>>();

  constructor(home: string = HOME) {
    this.file = join(home, "idempotency.json");
  }

  private async load(): Promise<Record<string, IdempotencyEntry>> {
    if (!this.entries) {
      const data = await readJson<{ version: 1; entries: Record<string, IdempotencyEntry> }>(
        this.file,
        { version: 1, entries: {} },
      );
      this.entries = data.entries ?? {};
    }
    return this.entries;
  }

  // Serializa mutaciones del archivo dentro del proceso.
  private mutate<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => {});
    return run;
  }

  private async persist(): Promise<void> {
    await writeFileAtomic(
      this.file,
      JSON.stringify({ version: 1, entries: this.entries ?? {} }, null, 2),
    );
  }

  async get(key: string): Promise<IdempotencyEntry | undefined> {
    return (await this.load())[key];
  }

  async list(): Promise<IdempotencyEntry[]> {
    return Object.values(await this.load()).sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt),
    );
  }

  async forget(key: string): Promise<boolean> {
    return this.mutate(async () => {
      const entries = await this.load();
      if (!(key in entries)) return false;
      delete entries[key];
      await this.persist();
      return true;
    });
  }

  // Borra claves "done" viejas; las "pending" nunca se borran solas.
  async prune(maxAgeMs: number, now = Date.now()): Promise<number> {
    return this.mutate(async () => {
      const entries = await this.load();
      let removed = 0;
      for (const [key, e] of Object.entries(entries)) {
        if (e.status === "done" && now - Date.parse(e.completedAt ?? e.createdAt) > maxAgeMs) {
          delete entries[key];
          removed++;
        }
      }
      if (removed) await this.persist();
      return removed;
    });
  }

  // Ejecuta `fn` una sola vez por clave. El resultado debe ser
  // serializable a JSON (se guarda tal cual para devolverlo al repetir).
  async execute<T>(key: string, fn: () => Promise<T>, opts: ExecuteOptions<T> = {}): Promise<T> {
    if (!key || key.length > 200) throw new Error("Clave de idempotencia inválida (1-200 chars)");
    // Mutex por clave: llamadas concurrentes con la misma clave esperan.
    const prev = this.keyChains.get(key) ?? Promise.resolve();
    const run = prev.then(
      () => this.executeInner(key, fn, opts),
      () => this.executeInner(key, fn, opts),
    );
    this.keyChains.set(key, run.catch(() => {}));
    return run;
  }

  private async executeInner<T>(
    key: string,
    fn: () => Promise<T>,
    opts: ExecuteOptions<T>,
  ): Promise<T> {
    const existing = await this.mutate(async () => {
      const entries = await this.load();
      const e = entries[key];
      if (e?.status === "done") return e;
      if (e?.status === "pending" && !opts.reconcile && opts.onPending !== "rerun") {
        throw new IdempotencyPendingError(key, e.createdAt);
      }
      if (!e) {
        entries[key] = {
          key,
          action: opts.action,
          status: "pending",
          createdAt: new Date().toISOString(),
          attempts: 0,
        };
      }
      entries[key].attempts++;
      if (opts.action) entries[key].action = opts.action;
      // Intención persistida ANTES del efecto: si esto falla, no se ejecuta.
      await this.persist();
      return entries[key];
    });
    if (existing.status === "done") return existing.result as T;

    if (existing.attempts > 1 && opts.reconcile) {
      const reconciled = await opts.reconcile();
      if (reconciled !== undefined) {
        await this.markDone(key, reconciled);
        return reconciled;
      }
      // El efecto no ocurrió: se ejecuta ahora (sigue "pending").
    }

    const result = await fn(); // si fn lanza, la clave queda "pending"
    await this.markDone(key, result);
    return result;
  }

  private async markDone(key: string, result: unknown): Promise<void> {
    await this.mutate(async () => {
      const entries = await this.load();
      const e = entries[key];
      if (!e) return;
      e.status = "done";
      e.result = result ?? null;
      e.completedAt = new Date().toISOString();
      try {
        await this.persist();
      } catch (err) {
        // El efecto ya ocurrió pero no se pudo registrar: la clave queda
        // "pending" en disco y el error lo dice claro (reconciliar luego).
        e.status = "pending";
        delete e.result;
        delete e.completedAt;
        throw new Error(
          `Efecto de "${key}" realizado pero no se pudo persistir el resultado: ${(err as Error).message}. ` +
            `La clave queda pendiente; no repitas sin reconciliar.`,
        );
      }
    });
  }
}

// Envoltorio listo para acciones con efecto (enviar correo, publicar, push).
export async function idempotent<T>(
  store: IdempotencyStore,
  key: string | undefined,
  action: string,
  fn: () => Promise<T>,
  opts: Omit<ExecuteOptions<T>, "action"> = {},
): Promise<T> {
  if (!key) return fn();
  return store.execute(key, fn, { ...opts, action });
}

// ---------------------------------------------------------------------------
// Límites de gasto / tokens por tarea y por día (home/usage.json)
// ---------------------------------------------------------------------------

export interface UsageTotals {
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  calls: number;
}
const zeroTotals = (): UsageTotals => ({ tokensIn: 0, tokensOut: 0, costUsd: 0, calls: 0 });

export interface BudgetLimits {
  taskTokenLimit?: number; // 0/undefined = sin límite
  dayTokenLimit?: number;
  taskCostLimitUsd?: number;
  dayCostLimitUsd?: number;
}

export class BudgetExceededError extends Error {
  constructor(
    public scope: "tarea" | "día",
    public detail: string,
  ) {
    super(`Límite de ${scope} excedido: ${detail}. Freno automático: no se hacen más llamadas.`);
    this.name = "BudgetExceededError";
  }
}

interface UsageFile {
  version: 1;
  days: Record<string, UsageTotals>;
  tasks: Record<string, UsageTotals & { day: string; startedAt: string }>;
}

const envNum = (name: string) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : undefined;
};

export function budgetLimitsFromEnv(): BudgetLimits {
  return {
    taskTokenLimit: envNum("AGENT_TASK_TOKEN_LIMIT"),
    dayTokenLimit: envNum("AGENT_DAY_TOKEN_LIMIT"),
    taskCostLimitUsd: envNum("AGENT_TASK_COST_LIMIT_USD"),
    dayCostLimitUsd: envNum("AGENT_DAY_COST_LIMIT_USD"),
  };
}

// Costo estimado con precios por millón de tokens configurables por entorno
// (AGENT_PRICE_IN_PER_MTOK / AGENT_PRICE_OUT_PER_MTOK); sin precios, 0.
export function estimateCostUsd(tokensIn: number, tokensOut: number): number {
  const pin = Number(process.env.AGENT_PRICE_IN_PER_MTOK ?? 0);
  const pout = Number(process.env.AGENT_PRICE_OUT_PER_MTOK ?? 0);
  return (tokensIn / 1e6) * (Number.isFinite(pin) ? pin : 0) +
    (tokensOut / 1e6) * (Number.isFinite(pout) ? pout : 0);
}

export class BudgetTracker {
  readonly file: string;
  private data: UsageFile | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private limits: BudgetLimits;
  private now: () => Date;

  constructor(
    home: string = HOME,
    limits: BudgetLimits = budgetLimitsFromEnv(),
    now: () => Date = () => new Date(),
  ) {
    this.file = join(home, "usage.json");
    this.limits = limits;
    this.now = now;
  }

  private dayKey(d = this.now()): string {
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  private async load(): Promise<UsageFile> {
    if (!this.data) {
      this.data = await readJson<UsageFile>(this.file, { version: 1, days: {}, tasks: {} });
      this.data.days ??= {};
      this.data.tasks ??= {};
    }
    return this.data;
  }

  private mutate<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => {});
    return run;
  }

  private async persist(): Promise<void> {
    await writeFileAtomic(this.file, JSON.stringify(this.data, null, 2));
  }

  private checkTotals(scope: "tarea" | "día", t: UsageTotals, tokenLimit?: number, costLimit?: number) {
    const tokens = t.tokensIn + t.tokensOut;
    if (tokenLimit && tokens >= tokenLimit) {
      throw new BudgetExceededError(scope, `${tokens} tokens >= límite ${tokenLimit}`);
    }
    if (costLimit && t.costUsd >= costLimit) {
      throw new BudgetExceededError(scope, `$${t.costUsd.toFixed(4)} USD >= límite $${costLimit} USD`);
    }
  }

  // Freno previo: llamar antes de cada llamada al modelo.
  async assertWithinBudget(taskId?: string): Promise<void> {
    const data = await this.load();
    const day = data.days[this.dayKey()] ?? zeroTotals();
    this.checkTotals("día", day, this.limits.dayTokenLimit, this.limits.dayCostLimitUsd);
    if (taskId) {
      const task = data.tasks[taskId] ?? zeroTotals();
      this.checkTotals("tarea", task, this.limits.taskTokenLimit, this.limits.taskCostLimitUsd);
    }
  }

  // Registra consumo real (persistente). Si con este cargo se cruza un
  // límite, lanza BudgetExceededError DESPUÉS de registrar: el consumo
  // ya ocurrió y el reporte debe decir la verdad; el freno corta lo demás.
  async charge(c: {
    taskId?: string;
    tokensIn?: number;
    tokensOut?: number;
    costUsd?: number;
  }): Promise<{ day: UsageTotals; task?: UsageTotals }> {
    return this.mutate(async () => {
      const data = await this.load();
      const dayKey = this.dayKey();
      const day = (data.days[dayKey] ??= zeroTotals());
      const tokensIn = c.tokensIn ?? 0;
      const tokensOut = c.tokensOut ?? 0;
      const costUsd = c.costUsd ?? estimateCostUsd(tokensIn, tokensOut);
      let task: (UsageTotals & { day: string; startedAt: string }) | undefined;
      if (c.taskId) {
        task = data.tasks[c.taskId] ??= {
          ...zeroTotals(),
          day: dayKey,
          startedAt: this.now().toISOString(),
        };
      }
      for (const t of [day, task]) {
        if (!t) continue;
        t.tokensIn += tokensIn;
        t.tokensOut += tokensOut;
        t.costUsd += costUsd;
        t.calls++;
      }
      await this.persist();
      // Freno: si ya se cruzó, error claro (el cargo quedó registrado).
      this.checkTotals("día", day, this.limits.dayTokenLimit, this.limits.dayCostLimitUsd);
      if (task) this.checkTotals("tarea", task, this.limits.taskTokenLimit, this.limits.taskCostLimitUsd);
      return { day: { ...day }, task: task ? { ...task } : undefined };
    });
  }

  async usage(day?: string): Promise<{ day: string; totals: UsageTotals; tasks: Record<string, UsageTotals> }> {
    const data = await this.load();
    const key = day ?? this.dayKey();
    const tasks: Record<string, UsageTotals> = {};
    for (const [id, t] of Object.entries(data.tasks)) {
      if (t.day === key) tasks[id] = { tokensIn: t.tokensIn, tokensOut: t.tokensOut, costUsd: t.costUsd, calls: t.calls };
    }
    return { day: key, totals: { ...(data.days[key] ?? zeroTotals()) }, tasks };
  }

  async report(day?: string): Promise<string> {
    const { day: key, totals, tasks } = await this.usage(day);
    const lim = (v?: number, fmt = (n: number) => String(n)) => (v ? ` / límite ${fmt(v)}` : "");
    const lines = [
      `Consumo ${key}: ${totals.calls} llamadas, ${totals.tokensIn} tokens entrada + ${totals.tokensOut} salida = ${totals.tokensIn + totals.tokensOut}${lim(this.limits.dayTokenLimit)}, $${totals.costUsd.toFixed(4)} USD${lim(this.limits.dayCostLimitUsd, n => `$${n}`)}`,
    ];
    for (const [id, t] of Object.entries(tasks)) {
      lines.push(
        `- tarea ${id}: ${t.calls} llamadas, ${t.tokensIn + t.tokensOut} tokens${lim(this.limits.taskTokenLimit)}, $${t.costUsd.toFixed(4)} USD${lim(this.limits.taskCostLimitUsd, n => `$${n}`)}`,
      );
    }
    return lines.join("\n");
  }
}

// ---------------------------------------------------------------------------
// Registro estructurado JSON lines (home/logs/agent.jsonl)
// ---------------------------------------------------------------------------

export interface LogEntry {
  ts: string;
  type: string; // qué: "tool", "model", "approval", "error", ...
  msg: string;
  why?: string; // por qué
  data?: Record<string, unknown>;
}

function redactDeep(value: unknown): unknown {
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v)]));
  }
  return value;
}

export class AgentLog {
  readonly file: string;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(home: string = HOME) {
    this.file = join(home, "logs", "agent.jsonl");
  }

  // Nunca tumba al agente: si el disco falla devuelve false.
  async log(type: string, msg: string, opts: { why?: string; data?: Record<string, unknown> } = {}): Promise<boolean> {
    const entry: LogEntry = {
      ts: new Date().toISOString(),
      type,
      msg: redactSecrets(msg),
      ...(opts.why ? { why: redactSecrets(opts.why) } : {}),
      ...(opts.data ? { data: redactDeep(opts.data) as Record<string, unknown> } : {}),
    };
    const line = redactSecrets(JSON.stringify(entry)) + "\n";
    const run = this.chain.then(async () => {
      await mkdir(dirname(this.file), { recursive: true });
      await appendFile(this.file, line, { mode: 0o600 });
      return true;
    });
    this.chain = run.catch(() => false);
    return run.catch(() => false);
  }

  async query(q: {
    type?: string;
    since?: string; // ISO
    until?: string; // ISO
    text?: string; // subcadena en msg/why/data
    limit?: number;
  } = {}): Promise<LogEntry[]> {
    const raw = await readFile(this.file, "utf8").catch(() => "");
    const out: LogEntry[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      let entry: LogEntry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue; // línea corrupta (caída a mitad de escritura): se salta
      }
      if (q.type && entry.type !== q.type) continue;
      if (q.since && entry.ts < q.since) continue;
      if (q.until && entry.ts > q.until) continue;
      if (q.text && !JSON.stringify(entry).toLowerCase().includes(q.text.toLowerCase())) continue;
      out.push(entry);
    }
    return q.limit ? out.slice(-q.limit) : out;
  }
}

// ---------------------------------------------------------------------------
// Reintentos genéricos con espera exponencial + jitter (red que falla)
// ---------------------------------------------------------------------------

export interface RetryOptions {
  maxAttempts?: number;
  baseMs?: number;
  maxMs?: number;
  retryOn?: (err: unknown, attempt: number) => boolean;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  onRetry?: (err: unknown, attempt: number, waitMs: number) => void;
}

export const defaultSleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

export function backoffMs(attempt: number, baseMs: number, maxMs: number, random = Math.random): number {
  const exp = Math.min(maxMs, baseMs * 2 ** attempt);
  return Math.round(exp / 2 + random() * (exp / 2)); // jitter: 50-100% del techo
}

export async function withRetry<T>(fn: (attempt: number) => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const maxAttempts = opts.maxAttempts ?? 4;
  const baseMs = opts.baseMs ?? 500;
  const maxMs = opts.maxMs ?? 30_000;
  const sleep = opts.sleep ?? defaultSleep;
  let lastErr: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      const retryable = opts.retryOn ? opts.retryOn(err, attempt) : true;
      if (!retryable || attempt === maxAttempts - 1) throw err;
      const wait = backoffMs(attempt, baseMs, maxMs, opts.random);
      opts.onRetry?.(err, attempt, wait);
      await sleep(wait);
    }
  }
  throw lastErr;
}

// ---------------------------------------------------------------------------
// Herramientas de consulta (namespace "robustez"; registrar en registry.ts)
// ---------------------------------------------------------------------------

export function robustezNamespace(deps: {
  home?: string;
  log?: AgentLog;
  budget?: BudgetTracker;
  idempotency?: IdempotencyStore;
} = {}): Namespace {
  const log = deps.log ?? new AgentLog(deps.home);
  const budget = deps.budget ?? new BudgetTracker(deps.home);
  const idem = deps.idempotency ?? new IdempotencyStore(deps.home);
  const str = { type: "string" } as const;
  const num = { type: "number" } as const;
  return {
    name: "robustez",
    description: "Registro estructurado, consumo/límites e idempotencia",
    tools: [
      {
        name: "log_query",
        description: "Consulta el registro estructurado (type, since, until ISO, text, limit)",
        parameters: { type: "object", properties: { type: str, since: str, until: str, text: str, limit: num } },
        run: async ({ type, since, until, text, limit = 50 }) => {
          const entries = await log.query({ type, since, until, text, limit });
          return entries.length
            ? entries.map(e => `${e.ts} [${e.type}] ${e.msg}${e.why ? ` — ${e.why}` : ""}`).join("\n")
            : "(sin entradas)";
        },
      },
      {
        name: "usage_report",
        description: "Reporte de consumo de tokens/costo del día y por tarea, con límites",
        parameters: { type: "object", properties: { day: str } },
        run: async ({ day }) => budget.report(day),
      },
      {
        name: "idempotency_list",
        description: "Claves de idempotencia registradas (done/pending), sin resultados completos",
        parameters: { type: "object", properties: {} },
        run: async () => {
          const entries = await idem.list();
          return entries.length
            ? entries.map(e => `${e.key} [${e.status}] ${e.action ?? ""} desde ${e.createdAt} intentos=${e.attempts}`).join("\n")
            : "(sin claves)";
        },
      },
    ],
  };
}

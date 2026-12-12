// Pruebas ronda A (robustez): idempotencia persistente, límites de
// gasto/tokens, registro JSON lines y caos (proceso asesinado, red que
// falla, escritura que falla). Correr con AGENT_HOME temporal:
//   AGENT_HOME=$(mktemp -d) bun run src/test-ronda-a.ts
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { HOME } from "./tools.ts";
import {
  AgentLog,
  BudgetExceededError,
  BudgetTracker,
  IdempotencyPendingError,
  IdempotencyStore,
  estimateCostUsd,
  robustezNamespace,
  withRetry,
} from "./robustez.ts";

let failures = 0;
let total = 0;
function check(name: string, ok: boolean) {
  total++;
  console.log(`${ok ? "✓" : "✗"} ${name}`);
  if (!ok) failures++;
}
const sub = async (name: string) => {
  const dir = join(HOME, name);
  await mkdir(dir, { recursive: true });
  return dir;
};

// --- Idempotencia básica + reinicio simulado ---
{
  const home = await sub("idem");
  const store = new IdempotencyStore(home);
  let effects = 0;
  const fn = async () => `resultado-${++effects}`;
  const r1 = await store.execute("correo-1", fn, { action: "mail_send" });
  const r2 = await store.execute("correo-1", fn);
  check("idempotencia: misma clave no repite el efecto", effects === 1 && r1 === r2);
  const trasReinicio = new IdempotencyStore(home); // instancia nueva = proceso nuevo
  const r3 = await trasReinicio.execute("correo-1", fn);
  check("idempotencia: sobrevive reinicio (registro en disco)", effects === 1 && r3 === "resultado-1");
  const r4 = await trasReinicio.execute("correo-2", fn);
  check("idempotencia: clave distinta sí ejecuta", effects === 2 && r4 === "resultado-2");

  let concurrent = 0;
  const results = await Promise.all(
    Array.from({ length: 5 }, () =>
      store.execute("conc-1", async () => {
        await new Promise(r => setTimeout(r, 20));
        return ++concurrent;
      }),
    ),
  );
  check("idempotencia: concurrentes con la misma clave ejecutan una vez",
    concurrent === 1 && results.every(r => r === 1));

  // Fallo del efecto -> pending; sin reconciliar no se repite.
  await store.execute("falla-1", async () => { throw new Error("boom"); }).catch(() => {});
  const pendingErr = await store.execute("falla-1", async () => "no-deberia").catch(e => e);
  check("idempotencia: pending sin reconciliar falla cerrado (no duplica)",
    pendingErr instanceof IdempotencyPendingError);
  let reran = 0;
  const reconciled = await store.execute("falla-1", async () => { reran++; return "nuevo"; }, {
    reconcile: async () => "ya-ocurrio",
  });
  check("idempotencia: reconcile confirma efecto previo sin repetir",
    reconciled === "ya-ocurrio" && reran === 0);

  await store.execute("falla-2", async () => { throw new Error("boom"); }).catch(() => {});
  const rerun = await store.execute("falla-2", async () => "ejecutado-ahora", {
    reconcile: async () => undefined, // el efecto no ocurrió
  });
  check("idempotencia: reconcile sin efecto previo re-ejecuta", rerun === "ejecutado-ahora");

  const pruned = await store.prune(-1); // todo lo done es "viejo"
  const left = await store.list();
  check("idempotencia: prune borra done y respeta pending",
    pruned >= 3 && left.every(e => e.status === "pending"));
}

// --- Caos: proceso hijo asesinado a mitad de tarea ---
{
  const home = await sub("caos-hijo");
  const effectFile = join(home, "efectos.txt");
  const readyFile = join(home, "listo.txt");
  const childScript = join(home, "hijo.ts");
  await writeFile(childScript, `
import { appendFile, writeFile } from "node:fs/promises";
import { IdempotencyStore } from ${JSON.stringify(join(import.meta.dir, "robustez.ts"))};
const store = new IdempotencyStore(process.env.CHILD_HOME);
await store.execute(process.env.CHILD_KEY, async () => {
  if (process.env.CHILD_MODE === "efecto-antes") {
    await appendFile(process.env.EFFECT_FILE, "efecto\\n");
  }
  await writeFile(process.env.READY_FILE, "listo");
  await new Promise(r => setTimeout(r, 60000));
  await appendFile(process.env.EFFECT_FILE, "efecto\\n");
  return "ok";
});
`);
  const runChild = async (key: string, mode: string) => {
    const proc = Bun.spawn(["bun", "run", childScript], {
      env: {
        ...process.env,
        CHILD_HOME: home,
        CHILD_KEY: key,
        CHILD_MODE: mode,
        EFFECT_FILE: effectFile,
        READY_FILE: readyFile,
      },
      stdout: "ignore",
      stderr: "ignore",
    });
    for (let i = 0; i < 200; i++) {
      if (await readFile(readyFile, "utf8").catch(() => null)) break;
      await new Promise(r => setTimeout(r, 25));
    }
    proc.kill(9); // SIGKILL a mitad de tarea
    await proc.exited;
    await writeFile(readyFile, "").catch(() => {});
    const { rm } = await import("node:fs/promises");
    await rm(readyFile, { force: true });
  };
  const countEffects = async () =>
    ((await readFile(effectFile, "utf8").catch(() => "")) as string)
      .split("\n").filter(Boolean).length;

  // Caso 1: el efecto ocurrió y el proceso murió antes de registrar done.
  await runChild("hijo-1", "efecto-antes");
  check("caos hijo: efecto ocurrió una vez antes del kill", (await countEffects()) === 1);
  const store = new IdempotencyStore(home);
  const entry = await store.get("hijo-1");
  check("caos hijo: la clave quedó pending en disco", entry?.status === "pending");
  const sinReconciliar = await store
    .execute("hijo-1", async () => { await appendFile(effectFile, "efecto\n"); return "dup"; })
    .catch(e => e);
  check("caos hijo: sin reconciliar no se duplica tras el kill",
    sinReconciliar instanceof IdempotencyPendingError && (await countEffects()) === 1);
  const recuperado = await store.execute(
    "hijo-1",
    async () => { await appendFile(effectFile, "efecto\n"); return "dup"; },
    { reconcile: async () => ((await countEffects()) > 0 ? "ok" : undefined) },
  );
  check("caos hijo: reconcile recupera sin duplicar el efecto",
    recuperado === "ok" && (await countEffects()) === 1);

  // Caso 2: murió antes del efecto; reconcile dice que no ocurrió y se hace.
  await runChild("hijo-2", "efecto-despues");
  const antes = await countEffects();
  const hecho = await store.execute(
    "hijo-2",
    async () => { await appendFile(effectFile, "efecto\n"); return "ok-2"; },
    { reconcile: async () => undefined },
  );
  check("caos hijo: si el efecto no ocurrió, se ejecuta una sola vez al recuperar",
    hecho === "ok-2" && (await countEffects()) === antes + 1);
}

// --- Caos: red que falla (corte + 500) y reintento ---
{
  let hits = 0;
  const server = createServer((req, res) => {
    hits++;
    if (hits === 1) return req.socket.destroy(); // corte de red
    if (hits === 2) { res.writeHead(500); return res.end("error interno"); }
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("respuesta-ok");
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as any).port;
  const waits: number[] = [];
  const text = await withRetry(
    async () => {
      const res = await fetch(`http://127.0.0.1:${port}/`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.text();
    },
    { maxAttempts: 4, baseMs: 10, sleep: async ms => { waits.push(ms); } },
  );
  check("caos red: corte + 500 se recuperan con reintento", text === "respuesta-ok" && hits === 3);
  check("caos red: hubo esperas con backoff entre intentos", waits.length === 2 && waits.every(w => w > 0));

  let hits2 = 0;
  const err = await withRetry(
    async () => { hits2++; throw new Error("siempre falla"); },
    { maxAttempts: 3, baseMs: 1, sleep: async () => {} },
  ).catch(e => e);
  check("caos red: fallo permanente agota intentos y lanza el error",
    err instanceof Error && hits2 === 3);
  server.close();
}

// --- Caos: escritura que falla sin perder estado previo ---
{
  const home = await sub("escritura");
  const store = new IdempotencyStore(home);
  await store.execute("previa", async () => "guardado");
  const before = await readFile(join(home, "idempotency.json"), "utf8");

  // Ruta inválida: el "home" es un archivo regular (ENOTDIR al crear dirs).
  const fileAsHome = join(home, "soy-un-archivo");
  await writeFile(fileAsHome, "x");
  let effects = 0;
  const badStore = new IdempotencyStore(fileAsHome);
  const err = await badStore.execute("nueva", async () => { effects++; return 1; }).catch(e => e);
  check("caos escritura: error manejado y el efecto NO se ejecutó",
    err instanceof Error && effects === 0);
  const after = await readFile(join(home, "idempotency.json"), "utf8");
  const reread = await new IdempotencyStore(home).execute("previa", async () => "otro");
  check("caos escritura: el estado previo quedó intacto",
    before === after && reread === "guardado");

  // Archivo corrupto: se avisa y no se sobrescribe.
  const corruptHome = await sub("corrupto");
  await writeFile(join(corruptHome, "idempotency.json"), "{esto no es json");
  const corruptErr = await new IdempotencyStore(corruptHome)
    .execute("k", async () => 1).catch(e => e);
  const stillThere = await readFile(join(corruptHome, "idempotency.json"), "utf8");
  check("caos escritura: estado corrupto se reporta sin sobrescribirlo",
    /corrupto/.test(String(corruptErr?.message)) && stillThere === "{esto no es json");
}

// --- Límites de gasto/tokens ---
{
  const home = await sub("presupuesto");
  const budget = new BudgetTracker(home, { taskTokenLimit: 100, dayTokenLimit: 10_000 });
  await budget.assertWithinBudget("tarea-1");
  await budget.charge({ taskId: "tarea-1", tokensIn: 40, tokensOut: 20 });
  const crossErr = await budget
    .charge({ taskId: "tarea-1", tokensIn: 30, tokensOut: 20 })
    .catch(e => e);
  check("presupuesto: cruzar el límite de tarea frena con error claro",
    crossErr instanceof BudgetExceededError && crossErr.scope === "tarea");
  const assertErr = await budget.assertWithinBudget("tarea-1").catch(e => e);
  check("presupuesto: el freno previo bloquea llamadas siguientes",
    assertErr instanceof BudgetExceededError);
  const report = await budget.report();
  check("presupuesto: reporte con consumo y límite",
    report.includes("110") && report.includes("límite 100") && report.includes("tarea-1"));
  const trasReinicio = new BudgetTracker(home, { taskTokenLimit: 100 });
  const usage = await trasReinicio.usage();
  check("presupuesto: consumo persistente tras reinicio",
    usage.totals.tokensIn + usage.totals.tokensOut === 110 && usage.totals.calls === 2);

  const dayHome = await sub("presupuesto-dia");
  let fakeNow = new Date("2026-12-12T10:00:00");
  const dayBudget = new BudgetTracker(dayHome, { dayCostLimitUsd: 0.5 }, () => fakeNow);
  await dayBudget.charge({ tokensIn: 1000, tokensOut: 1000, costUsd: 0.3 });
  const dayErr = await dayBudget.charge({ costUsd: 0.3 }).catch(e => e);
  check("presupuesto: límite de costo por día frena",
    dayErr instanceof BudgetExceededError && dayErr.scope === "día");
  fakeNow = new Date("2026-12-13T10:00:00"); // día siguiente: contador nuevo
  await dayBudget.assertWithinBudget();
  const nextDay = await dayBudget.usage();
  check("presupuesto: al cambiar el día el contador arranca en cero",
    nextDay.day === "2026-12-13" && nextDay.totals.costUsd === 0);

  process.env.AGENT_PRICE_IN_PER_MTOK = "2";
  process.env.AGENT_PRICE_OUT_PER_MTOK = "8";
  check("presupuesto: estimación de costo por precios configurados",
    Math.abs(estimateCostUsd(500_000, 250_000) - 3) < 1e-9);
  delete process.env.AGENT_PRICE_IN_PER_MTOK;
  delete process.env.AGENT_PRICE_OUT_PER_MTOK;
}

// --- Registro estructurado JSON lines ---
{
  const home = await sub("registro");
  const log = new AgentLog(home);
  await log.log("tool", "mail_send a ana@ejemplo.mx", { why: "usuario lo pidió", data: { id: 7 } });
  await log.log("model", "llamada al modelo", { data: { tokens: 123 } });
  await log.log("error", "falló con api_key=secreto-de-prueba-123456 y Bearer abcdefghijklmnop", {
    why: "red caída",
  });
  const raw = await readFile(join(home, "logs", "agent.jsonl"), "utf8");
  check("registro: secretos redactados en disco",
    !raw.includes("secreto-de-prueba-123456") && !raw.includes("abcdefghijklmnop") &&
    raw.includes("[secreto-redactado]"));
  const lines = raw.trim().split("\n").map(l => JSON.parse(l));
  check("registro: JSON lines con qué/cuándo/por qué",
    lines.length === 3 && lines[0].type === "tool" && Boolean(lines[0].ts) &&
    lines[0].why === "usuario lo pidió");
  check("registro: consulta por tipo", (await log.query({ type: "model" })).length === 1);
  check("registro: consulta por texto", (await log.query({ text: "ana@ejemplo" })).length === 1);
  check("registro: consulta por fecha",
    (await log.query({ since: "2999-01-01T00:00:00Z" })).length === 0 &&
    (await log.query({ until: "2999-01-01T00:00:00Z" })).length === 3);
  await appendFile(join(home, "logs", "agent.jsonl"), "{linea corrupta\n");
  check("registro: línea corrupta se salta sin tumbar la consulta",
    (await log.query({})).length === 3);

  const ns = robustezNamespace({ home });
  const tool = (n: string) => ns.tools.find(t => t.name === n)!;
  check("registro: herramienta log_query", (await tool("log_query").run({ type: "tool" })).includes("mail_send"));
  check("registro: herramienta usage_report", (await tool("usage_report").run({})).includes("Consumo"));
  check("registro: herramienta idempotency_list", (await tool("idempotency_list").run({})).length > 0);
}

console.log(
  failures === 0
    ? `\nRONDA A: TODAS LAS PRUEBAS PASARON (${total} verificaciones)`
    : `\nRONDA A: ${failures}/${total} FALLOS`,
);
process.exit(failures === 0 ? 0 : 1);

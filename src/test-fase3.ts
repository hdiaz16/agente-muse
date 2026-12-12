// Pruebas fase 3. Correr con AGENT_HOME temporal:
//   AGENT_HOME=$(mktemp -d) bun run src/test-fase3.ts
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { HOME } from "./tools.ts";
import { MockProvider } from "./provider.ts";
import { createApp } from "./app.ts";
import { Scheduler } from "./scheduler.ts";
import { HookWatcher } from "./hooks.ts";
import { runProactiveCheck, withinWindow } from "./proactive.ts";
import { recall, todayStamp } from "./memory.ts";

let failures = 0;
function check(name: string, ok: boolean) {
  console.log(`${ok ? "✓" : "✗"} ${name}`);
  if (!ok) failures++;
}

await mkdir(join(HOME, "memory"), { recursive: true });
await writeFile(join(HOME, "SOUL.md"), "Directo y claro.");
await writeFile(join(HOME, "USER.md"), "Hector, Colima.");
await writeFile(join(HOME, "PROACTIVE_PREFERENCES.md"), "Avisar de 06:30 a 21:30 hora local.");
await writeFile(
  join(HOME, "MEMORY.md"),
  "# Memoria\n- Pendiente: revisar el prototipo mañana\n- Dato: a Hector le gusta el café\n",
);

// --- Memoria profunda: recall + nota diaria vía remember ---
const provider = new MockProvider([
  { text: "", toolCalls: [{ id: "1", name: "load_tool_namespace", args: { paths: ["memory", "schedule", "hooks", "delegate"] } }] },
  { text: "", toolCalls: [{ id: "2", name: "remember", args: { fact: "El prototipo ya delega sub-agentes." } }] },
  { text: "", toolCalls: [{ id: "3", name: "recall", args: { query: "café Hector" } }] },
  { text: "Memoria verificada.", toolCalls: [] },
]);
const childProvider = new MockProvider([{ text: "Resultado del sub-agente: 42.", toolCalls: [] }]);
const app = await createApp({
  provider,
  providerFactory: () => childProvider,
  approve: async () => true,
});
const reply = await app.agent.turn("Recuerda y busca");
check("turno memoria responde", reply === "Memoria verificada.");
const daily = await readFile(join(HOME, "memory", `${todayStamp()}.md`), "utf8").catch(() => "");
check("remember escribió nota diaria", daily.includes("delega sub-agentes"));
const hits = await recall("café");
check("recall encuentra en MEMORY.md", hits.some(h => h.text.includes("café")));

// --- Delegate: handoff sin bloquear, profundidad ---
const provider2 = new MockProvider([
  { text: "", toolCalls: [{ id: "1", name: "delegate", args: { assignment: "Calcula la respuesta" } }] },
  { text: "Delegado, sigo en lo mío.", toolCalls: [] },
  { text: "El sub-agente dijo 42.", toolCalls: [] },
]);
// Nuevo agente con guion de delegación reutilizando la app: cambiamos proveedor
(app.agent as any).provider = provider2;
const r1 = await app.agent.turn("Delega el cálculo");
check("delegate no bloquea el turno", r1 === "Delegado, sigo en lo mío.");
await app.agent.waitForDelegates(5_000);
check("handoff llegó al padre", app.agent.handoffs.some(h => h.includes("42")));
const r2 = await app.agent.turn("¿Qué dijo?");
check("handoff se integra al siguiente turno", r2 === "El sub-agente dijo 42.");

// --- Scheduler: crear, vencer, correr, stopWhen ---
const scheduler = new Scheduler(join(HOME, "cron-test.json"));
await scheduler.load();
const job = await scheduler.create({
  name: "chequeo",
  instructions: "Revisa pendientes",
  everyMinutes: 30,
  stopWhen: "una vez",
});
check("scheduler crea y persiste", scheduler.jobs.length === 1);
const ran = await scheduler.tick(new Date(), async () => "sin novedad");
check("scheduler corre el vencido", ran.length === 1 && ran[0].result === "sin novedad");
check("stopWhen una vez desactiva", scheduler.jobs[0].enabled === false);
check("registro de corridas", scheduler.jobs[0].runs.length === 1);
const job2 = await scheduler.create({ name: "diario", instructions: "Resumen", atTime: "09:00" });
const morning = new Date("2026-12-12T15:30:00Z"); // 09:30 en Colima (UTC-6)
check("atTime vence después de la hora", scheduler.isDue(job2, morning));
await scheduler.remove(job2.id);
check("scheduler borra", scheduler.jobs.length === 1);

// --- Hooks: cambio de archivo detectado, sin cambio silencio ---
const watched = join(HOME, "vigilado.txt");
await writeFile(watched, "versión 1");
const watcher = new HookWatcher(join(HOME, "hooks-test.json"));
await watcher.load();
await watcher.create({ kind: "file", target: watched, intervalMinutes: 0 });
check("hook sin cambio no avisa", (await watcher.check()).length === 0);
await writeFile(watched, "versión 2");
const changed = await watcher.check();
check("hook detecta cambio", changed.length === 1);
check("hook no repite el mismo cambio", (await watcher.check()).length === 0);

// --- Proactividad: horario, dedup, decisiones registradas ---
check("dentro de horario 10:00 Colima", withinWindow(new Date("2026-12-12T16:00:00Z"), { from: 6.5, to: 21.5 }));
check("fuera de horario 03:00 Colima", !withinWindow(new Date("2026-12-12T09:00:00Z"), { from: 6.5, to: 21.5 }));
const logFile = join(HOME, "proactive-test.json");
const night = await runProactiveCheck(new Date("2026-12-12T09:00:00Z"), logFile);
check("de noche no envía", night.toSend.length === 0 && night.decisions[0]?.reason.includes("fuera de horario"));
const day = await runProactiveCheck(new Date("2026-12-12T16:00:00Z"), logFile);
check("de día envía el pendiente", day.toSend.length === 1);
const again = await runProactiveCheck(new Date("2026-12-12T17:00:00Z"), logFile);
check("dedup: no repite el aviso", again.toSend.length === 0 && again.decisions[0]?.reason.includes("already_handled"));

console.log(failures === 0 ? "\nFASE 3: TODAS LAS PRUEBAS PASARON" : `\nFASE 3: ${failures} FALLOS`);
process.exit(failures === 0 ? 0 : 1);

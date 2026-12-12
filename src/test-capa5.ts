// Pruebas capa 5 (infraestructura). Correr con AGENT_HOME temporal.
import { mkdir, writeFile, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { HOME } from "./tools.ts";
import { Supervisor, JobLedger, notify, backupHome, backupStatus } from "./infra.ts";

let failures = 0;
function check(name: string, ok: boolean) {
  console.log(`${ok ? "✓" : "✗"} ${name}`);
  if (!ok) failures++;
}
await mkdir(HOME, { recursive: true });
await writeFile(join(HOME, "MEMORY.md"), "# Memoria\n- dato de prueba\n");
await writeFile(join(HOME, "PROACTIVE_PREFERENCES.md"), "06:30–21:30");

// Supervisor: relanza un proceso que muere.
let restarts = 0;
const supervisor = new Supervisor({
  command: process.execPath,
  args: ["-e", "process.exit(1)"],
  baseDelayMs: 50,
  maxRestarts: 3,
  onRestart: () => restarts++,
});
supervisor.start();
await new Promise(r => setTimeout(r, 900));
supervisor.stop();
check("supervisor relanza tras caída", restarts >= 1);

// Reanudación: trabajo huérfano tras reinicio.
const ledgerFile = join(HOME, "jobs-test.json");
const ledger = new JobLedger(ledgerFile);
await ledger.load();
await ledger.begin("job-1", "tarea larga");
const ledgerAfterRestart = new JobLedger(ledgerFile);
const interrupted = await ledgerAfterRestart.load();
check("trabajo huérfano marcado interrumpido", interrupted.length === 1 && interrupted[0].status === "interrupted");
await ledgerAfterRestart.begin("job-2", "tarea corta");
await ledgerAfterRestart.finish("job-2", true, "ok");
check("trabajo terminado queda done", ledgerAfterRestart.list().find(j => j.id === "job-2")?.status === "done");

// Notificaciones: webhook mock + ventana horaria.
let webhookBody = "";
const webhookMock = Bun.serve({
  port: 0,
  async fetch(req) {
    webhookBody = await req.text();
    return Response.json({ ok: true });
  },
});
process.env.AGENT_NOTIFY_WEBHOOK = `http://localhost:${webhookMock.port}/hook`;
delete process.env.AGENT_NOTIFY_EMAIL;
const noon = new Date("2026-12-12T18:00:00Z"); // 12:00 en Colima
const sent = await notify("Aviso", "cuerpo de prueba", { now: noon });
check("webhook notifica dentro de ventana", sent.sent.includes("webhook") && webhookBody.includes("cuerpo de prueba"));
const night = new Date("2026-12-12T09:00:00Z"); // 03:00 en Colima
const skipped = await notify("Aviso", "no debe salir", { now: night });
check("fuera de ventana no notifica", skipped.sent.length === 0 && skipped.skipped?.includes("ventana") === true);
const urgent = await notify("Urgente", "sí sale", { now: night, urgent: true });
check("urgente sí notifica de noche", urgent.sent.includes("webhook"));
webhookMock.stop(true);

// Respaldos con rotación.
for (let i = 0; i < 4; i++) {
  await backupHome(3, new Date(Date.now() + i * 1000));
}
const backups = await readdir(join(HOME, "backups"));
check("rotación conserva solo 3 respaldos", backups.length === 3);
const latest = backups.sort().at(-1)!;
const backedMemory = await readFile(join(HOME, "backups", latest, "MEMORY.md"), "utf8");
check("respaldo contiene la memoria", backedMemory.includes("dato de prueba"));
check("backup_status lista respaldos", (await backupStatus()).includes(latest));

console.log(failures === 0 ? "\nCAPA 5: TODAS LAS PRUEBAS PASARON" : `\nCAPA 5: ${failures} FALLOS`);
process.exit(failures === 0 ? 0 : 1);

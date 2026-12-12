// Pruebas fase 4. Correr con AGENT_HOME temporal:
//   AGENT_HOME=$(mktemp -d) bun run src/test-fase4.ts
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { HOME } from "./tools.ts";
import { MockProvider } from "./provider.ts";
import { startServer } from "./server.ts";

let failures = 0;
function check(name: string, ok: boolean) {
  console.log(`${ok ? "✓" : "✗"} ${name}`);
  if (!ok) failures++;
}

await mkdir(HOME, { recursive: true });
await writeFile(join(HOME, "SOUL.md"), "Directo.");
await writeFile(join(HOME, "USER.md"), "Hector.");
await writeFile(join(HOME, "MEMORY.md"), "# Memoria\n");
await writeFile(join(HOME, "PROACTIVE_PREFERENCES.md"), "06:30–21:30");

// Guion: pide exec (consecuencial → tarjeta de aprobación), luego responde.
const provider = new MockProvider([
  { text: "", toolCalls: [{ id: "1", name: "exec", args: { command: "echo desde-web" } }] },
  { text: "Comando ejecutado con tu aprobación en la web.", toolCalls: [] },
]);

const handle = await startServer({ provider, port: 0 });
const base = `http://localhost:${handle.port}`;
try {
  const page = await fetch(base + "/");
  check("GET / sirve la interfaz", page.status === 200 && (await page.text()).includes("Agente personal"));

  const status = await (await fetch(base + "/api/status")).json();
  check("GET /api/status", status.ok === true && typeof status.scheduledJobs === "number");

  // Chat SSE: en cuanto llegue la tarjeta de aprobación, la aprobamos.
  const res = await fetch(base + "/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: "Ejecuta un saludo" }),
  });
  check("POST /api/chat es SSE", (res.headers.get("content-type") ?? "").includes("text/event-stream"));

  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let sawToolCall = false;
  let sawFinal = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const parts = buf.split("\n\n");
    buf = parts.pop() ?? "";
    for (const part of parts) {
      if (!part.startsWith("data: ")) continue;
      const ev = JSON.parse(part.slice(6));
      if (ev.type === "tool_call") sawToolCall = true;
      if (ev.type === "approval") {
        const ok = await fetch(base + "/api/approve", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: ev.id, approved: true }),
        });
        check("POST /api/approve resuelve la tarjeta", ok.status === 200);
      }
      if (ev.type === "final") sawFinal = ev.text.includes("aprobación en la web");
    }
  }
  check("SSE emitió tool_call", sawToolCall);
  check("SSE emitió respuesta final tras aprobar", sawFinal);

  const history = await (await fetch(base + "/api/history")).json();
  check("GET /api/history trae la sesión", Array.isArray(history) && history.length >= 3);

  const notFound = await fetch(base + "/no-existe");
  check("404 en ruta desconocida", notFound.status === 404);
} finally {
  handle.stop();
}

console.log(failures === 0 ? "\nFASE 4: TODAS LAS PRUEBAS PASARON" : `\nFASE 4: ${failures} FALLOS`);
process.exit(failures === 0 ? 0 : 1);

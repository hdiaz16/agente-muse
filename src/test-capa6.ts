// Pruebas capa 6 (pulido): widgets, metas, feed, voz opcional y panel web.
// Correr con AGENT_HOME temporal.
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { HOME } from "./tools.ts";
import { MockProvider } from "./provider.ts";
import {
  GoalStore,
  generateFeedEdition,
  listFeed,
  setWidgetSink,
  emitWidget,
  textToSpeech,
  speechToText,
  productNamespace,
  type Widget,
} from "./product.ts";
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
await writeFile(join(HOME, "FEED_PROMPT.md"), "Pendientes de ANIEDUCANDO y afiliados, breve.");

// Widgets
const seen: Widget[] = [];
setWidgetSink(w => seen.push(w));
check("widget card emitido", emitWidget({ kind: "card", title: "Resumen", body: "Todo bien" }));
check("widget options emitido", emitWidget({ kind: "options", title: "¿Seguimos?", options: ["Sí", "No"] }));
check("widget list emitido", emitWidget({ kind: "list", title: "Pendientes", items: [{ label: "Subir viuda negra" }] }));
setWidgetSink(null);
check("sin interfaz conectada no finge", emitWidget({ kind: "card", title: "x", body: "y" }) === false);
check("sink recibió 3 widgets", seen.length === 3);

// Metas y seguimiento
const goals = new GoalStore(join(HOME, "goals-test.json"));
const goal = await goals.create("Monetizar ANIEDUCANDO");
await goals.logProgress(goal.id, "519 mil vistas en el Short de garrapata");
const listed = await new GoalStore(join(HOME, "goals-test.json")).list();
check("meta persiste con avance", listed.length === 1 && listed[0].log.length === 1);
await goals.setStatus(goal.id, "done");
check("meta se puede cerrar", (await goals.list())[0].status === "done");

// Feed con proveedor mock
const provider = new MockProvider([{ text: "Hoy: viuda negra pendiente de subir.", toolCalls: [] }]);
const edition = await generateFeedEdition(provider, "contexto de prueba");
check("feed genera edición con el prompt del usuario", edition.body.includes("viuda negra"));
check("feed se guarda y se lista", (await listFeed()).length === 1);

// Voz: sin clave, error claro (no finge audio)
delete process.env.AGENT_VOICE_URL;
delete process.env.AGENT_VOICE_KEY;
delete process.env.AGENT_API_KEY;
let ttsError = "";
try {
  await textToSpeech("hola", join(HOME, "voz.mp3"));
} catch (e: any) {
  ttsError = e.message;
}
check("TTS sin clave da error de configuración", ttsError.includes("sin configurar"));

// Voz con API mock
const voiceMock = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname.endsWith("/audio/speech")) return new Response(new Uint8Array([1, 2, 3]));
    if (url.pathname.endsWith("/audio/transcriptions")) return Response.json({ text: "hola agente" });
    return new Response("no", { status: 404 });
  },
});
process.env.AGENT_VOICE_URL = `http://localhost:${voiceMock.port}/v1`;
process.env.AGENT_VOICE_KEY = "clave-voz-mock";
const audioPath = await textToSpeech("hola", join(HOME, "voz.mp3"));
check("TTS mock guarda audio", (await readFile(audioPath)).length === 3);
check("STT mock transcribe", (await speechToText(audioPath)) === "hola agente");
voiceMock.stop(true);

// Namespace de producto
const ns = productNamespace(goals, provider);
check("goal_list por herramienta", (await ns.tools.find(t => t.name === "goal_list")!.run({})).includes("Monetizar"));

// Panel web: /api/goals, /api/feed y widget por SSE
const webProvider = new MockProvider([
  {
    text: "",
    toolCalls: [
      { id: "1", name: "load_tool_namespace", args: { paths: ["product"] } },
    ],
  },
  {
    text: "",
    toolCalls: [
      {
        id: "2",
        name: "show_widget",
        args: { kind: "options", title: "¿Qué sigue?", options: ["Subir video", "Descansar"] },
      },
    ],
  },
  { text: "Widget mostrado.", toolCalls: [] },
]);
const handle = await startServer({ provider: webProvider, port: 0 });
try {
  const base = `http://localhost:${handle.port}`;
  const page = await (await fetch(base + "/")).text();
  check("interfaz trae panel de metas y feed", page.includes("Metas") && page.includes("Feed"));
  const goalsApi = await (await fetch(base + "/api/goals")).json();
  check("GET /api/goals", Array.isArray(goalsApi));
  const feedApi = await (await fetch(base + "/api/feed")).json();
  check("GET /api/feed trae la edición", feedApi.length >= 1);
  const status = await (await fetch(base + "/api/status")).json();
  check("status incluye conectores", typeof status.connectors === "string");

  const res = await fetch(base + "/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: "muestra opciones" }),
  });
  const text = await res.text();
  check("widget viaja por SSE", text.includes('"type":"widget"') && text.includes("Subir video"));
} finally {
  handle.stop();
}

console.log(failures === 0 ? "\nCAPA 6: TODAS LAS PRUEBAS PASARON" : `\nCAPA 6: ${failures} FALLOS`);
process.exit(failures === 0 ? 0 : 1);

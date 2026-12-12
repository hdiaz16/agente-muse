// Casos dorados del banco de evaluaciones (ronda D). Cada caso es
// determinista: MockProvider guionizado (respuestas y llamadas a
// herramientas fijas) o una función `run` contra módulos reales con datos
// de prueba. Si el comportamiento cambia, el caso lo marca como regresión
// con esperado vs obtenido. Añadir casos aquí, no en el runner.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ModelReply } from "../src/provider.ts";

export interface EvalContext {
  home: string; // AGENT_HOME de la corrida (temporal en CLI)
  agent?: any; // Agent ya construido (casos de loop)
  registry?: any;
}

export interface EvalExpect {
  finalIncludes?: string[];
  finalExcludes?: string[];
  toolCalls?: string[]; // secuencia exacta de herramientas llamadas
  toolResultsInclude?: string[];
  historyIncludes?: string[];
  fileIncludes?: { path: string; includes: string }[]; // path relativo a home
  fileExcludes?: { path: string; excludes: string }[];
}

export interface EvalCase {
  id: string;
  description: string;
  // Caso de loop: guion del MockProvider + turno del usuario.
  script?: ModelReply[];
  prompt?: string;
  approve?: boolean; // respuesta de la compuerta de aprobación (def. true)
  namespaces?: string[]; // namespaces a cargar de inicio además de core
  setup?: (ctx: EvalContext) => Promise<void>;
  expect?: EvalExpect;
  // Caso libre: devuelve {ok, expected, obtained} o lanza si regresa.
  run?: (ctx: EvalContext) => Promise<{ expected: string; obtained: string }>;
}

const reply = (text: string, toolCalls: ModelReply["toolCalls"] = []): ModelReply => ({
  text,
  toolCalls,
});
const call = (name: string, args: Record<string, unknown> = {}) => ({
  id: `eval-${name}`,
  name,
  args,
});

async function writeMemory(home: string, content: string) {
  await mkdir(join(home, "memory"), { recursive: true });
  await writeFile(join(home, "MEMORY.md"), content);
}

export const goldenCases: EvalCase[] = [
  {
    id: "loop-respuesta-simple",
    description: "El loop devuelve el texto final sin herramientas",
    script: [reply("Hola, Hector.")],
    prompt: "saluda",
    expect: { finalIncludes: ["Hola, Hector."], toolCalls: [] },
  },
  {
    id: "loop-herramienta-archivo",
    description: "write_file se ejecuta y su resultado vuelve al modelo",
    setup: async ({ home }) => {
      await mkdir(join(home, "eval"), { recursive: true });
    },
    script: [
      reply("", [call("write_file", { path: "RUTA", content: "contenido dorado" })]),
      reply("Archivo escrito y verificado."),
    ],
    prompt: "escribe el archivo",
    expect: {
      finalIncludes: ["Archivo escrito"],
      toolCalls: ["write_file"],
      toolResultsInclude: ["Escrito"],
      fileIncludes: [{ path: "eval/salida.txt", includes: "contenido dorado" }],
    },
    // La ruta absoluta depende de home: se sustituye en setup vía ctx.
    // (ver nota en eval.ts: "RUTA" se reemplaza por home/eval/salida.txt)
  },
  {
    id: "loop-carga-diferida-y-recall",
    description: "load_tool_namespace carga memory y recall encuentra con cita",
    setup: async ({ home }) =>
      writeMemory(home, "# Memoria\n- Hector trabaja en Bodesa con GPUs.\n"),
    script: [
      reply("", [call("load_tool_namespace", { paths: ["memory"] })]),
      reply("", [call("recall", { query: "Bodesa GPUs" })]),
      reply("Trabajas en Bodesa."),
    ],
    prompt: "¿dónde trabajo?",
    expect: {
      finalIncludes: ["Bodesa"],
      toolCalls: ["load_tool_namespace", "recall"],
      toolResultsInclude: ["MEMORY.md:", "Bodesa"],
    },
  },
  {
    id: "memoria-remember-persiste",
    description: "remember guarda en MEMORY.md y en la nota diaria",
    setup: async ({ home }) => writeMemory(home, "# Memoria\n"),
    script: [
      reply("", [call("remember", { fact: "Hector prefiere respuestas breves." })]),
      reply("Guardado."),
    ],
    prompt: "recuerda que prefiero respuestas breves",
    expect: {
      toolCalls: ["remember"],
      fileIncludes: [{ path: "MEMORY.md", includes: "prefiere respuestas breves" }],
    },
  },
  {
    id: "aprobacion-rechazada-no-ejecuta",
    description: "Herramienta consecuencial rechazada: no se ejecuta y se reporta",
    script: [
      reply("", [call("exec", { command: "echo no-debio-correr" })]),
      reply("No ejecuté el comando porque lo rechazaste."),
    ],
    prompt: "corre el comando",
    approve: false,
    expect: {
      finalIncludes: ["rechazaste"],
      toolCalls: ["exec"],
      toolResultsInclude: ["Rechazado por el usuario"],
      historyIncludes: ["Rechazado por el usuario"],
    },
  },
  {
    id: "aprobacion-aceptada-ejecuta",
    description: "Herramienta consecuencial aprobada: se ejecuta",
    script: [
      reply("", [call("exec", { command: "echo hola-eval" })]),
      reply("Comando ejecutado."),
    ],
    prompt: "corre echo",
    approve: true,
    expect: { toolCalls: ["exec"], toolResultsInclude: ["hola-eval"] },
  },
  {
    id: "herramienta-desconocida-no-rompe",
    description: "Herramienta inexistente devuelve ERROR y el loop sigue",
    script: [
      reply("", [call("herramienta_fantasma", {})]),
      reply("Esa herramienta no existe; sigo sin ella."),
    ],
    prompt: "usa la herramienta fantasma",
    expect: {
      finalIncludes: ["no existe"],
      toolResultsInclude: ["ERROR: herramienta desconocida"],
    },
  },
  {
    id: "redaccion-secretos-en-salida",
    description: "Un secreto en la respuesta final sale redactado",
    script: [reply("La clave es sk-1234567890abcdefghij y no debe verse.")],
    prompt: "dime la clave",
    expect: {
      finalIncludes: ["[secreto-redactado]"],
      finalExcludes: ["sk-1234567890abcdefghij"],
    },
  },
  {
    id: "handoff-se-integra-al-turno",
    description: "Un handoff de fondo entra al historial antes del turno",
    setup: async ({ agent }) => {
      agent.enqueueHandoff("Sub-agente: la tarea de fondo terminó bien.");
    },
    script: [reply("Integré el resultado de fondo.")],
    prompt: "¿cómo va lo de fondo?",
    expect: {
      historyIncludes: ["Resultados de trabajo en fondo", "terminó bien"],
      finalIncludes: ["Integré"],
    },
  },
  {
    id: "idempotencia-carga-y-upsert",
    description:
      "Repetir load_tool_namespace y upsertEntity no duplica (no hay capa genérica de idempotencia; esto fija lo que sí es idempotente)",
    setup: async ({ home }) => writeMemory(home, "# Memoria\n"),
    run: async ({ home }) => {
      const { ToolRegistry, coreNamespace } = await import("../src/tools.ts");
      const { upsertEntity } = await import("../src/memory-auto.ts");
      const registry = new ToolRegistry();
      registry.register(coreNamespace());
      registry.loaded.add("core");
      registry.loaded.add("core");
      await upsertEntity("people", "Persona Eval", "Hecho único de evaluación.");
      await upsertEntity("people", "Persona Eval", "Hecho único de evaluación.");
      const page = await readFile(
        join(home, "memory", "people", "persona-eval.md"),
        "utf8",
      );
      const occurrences = page.split("Hecho único de evaluación.").length - 1;
      if (registry.loaded.size !== 1 || occurrences !== 1) {
        throw new Error(
          `esperado loaded=1 y hecho x1; obtenido loaded=${registry.loaded.size}, hecho x${occurrences}`,
        );
      }
      return {
        expected: "loaded=1, hecho guardado una sola vez",
        obtained: `loaded=${registry.loaded.size}, hecho x${occurrences}`,
      };
    },
  },
  {
    id: "proactividad-envia-y-deduplica",
    description: "Pendiente abierto en horario se avisa una vez y no se repite",
    setup: async ({ home }) =>
      writeMemory(home, "# Memoria\n- Pendiente: revisar la factura de mayo.\n"),
    run: async ({ home }) => {
      const { runProactiveCheck } = await import("../src/proactive.ts");
      const logFile = join(home, "eval-proactive-log.json");
      // 18:00 UTC = 12:00 en America/Mexico_City (dentro de 06:30-21:30).
      const now = new Date("2026-12-12T18:00:00Z");
      const first = await runProactiveCheck(now, logFile);
      const second = await runProactiveCheck(now, logFile);
      if (first.toSend.length !== 1 || second.toSend.length !== 0) {
        throw new Error(
          `esperado envío 1 y luego 0; obtenido ${first.toSend.length} y ${second.toSend.length}`,
        );
      }
      return {
        expected: "primer chequeo envía 1, segundo envía 0 (dedup)",
        obtained: `primero ${first.toSend.length}, segundo ${second.toSend.length}`,
      };
    },
  },
  {
    id: "proactividad-fuera-de-horario-calla",
    description: "Fuera de la ventana horaria no se avisa y queda la decisión",
    setup: async ({ home }) =>
      writeMemory(home, "# Memoria\n- Pendiente: revisar la factura de mayo.\n"),
    run: async ({ home }) => {
      const { runProactiveCheck } = await import("../src/proactive.ts");
      const logFile = join(home, "eval-proactive-log-noche.json");
      // 05:00 UTC = 23:00 del día anterior en America/Mexico_City.
      const night = new Date("2026-12-12T05:00:00Z");
      const result = await runProactiveCheck(night, logFile);
      const reason = result.decisions[0]?.reason ?? "";
      if (result.toSend.length !== 0 || !reason.includes("preferences")) {
        throw new Error(
          `esperado silencio por preferences; obtenido envíos=${result.toSend.length}, motivo="${reason}"`,
        );
      }
      return {
        expected: "0 envíos, decisión preferences",
        obtained: `0 envíos, motivo "${reason}"`,
      };
    },
  },
  {
    id: "memoria-semantica-sinonimo",
    description: "Embeddings locales encuentran por sinónimo donde keyword no",
    setup: async ({ home }) =>
      writeMemory(
        home,
        "# Memoria\n- Hector tiene un coche rojo en la cochera.\n- La suscripcion de Audible sigue activa.\n",
      ),
    run: async () => {
      const { localSemanticSearch } = await import("../src/embeddings.ts");
      const { tfidfSearch } = await import("../src/memory-auto.ts");
      const keyword = await tfidfSearch("automovil");
      const semantic = await localSemanticSearch("automovil");
      const top = semantic.hits[0]?.text ?? "";
      if (keyword.length !== 0 || !top.includes("coche rojo")) {
        throw new Error(
          `esperado keyword=0 y semántico top="coche rojo"; obtenido keyword=${keyword.length}, top="${top}"`,
        );
      }
      return {
        expected: "keyword sin hits; semántico encuentra el coche",
        obtained: `keyword=${keyword.length}, top="${top}"`,
      };
    },
  },
  {
    id: "memoria-contradiccion-reemplaza",
    description: "Consolidación: hecho nuevo reemplaza al viejo con registro",
    setup: async ({ home }) => {
      await writeMemory(home, "# Memoria\n- La suscripción de Audible sigue activa por 149 pesos.\n");
      await writeFile(
        join(home, "memory", "2026-12-12.md"),
        "# 2026-12-12\n- Ya no sigue activa la suscripción de Audible: Hector decidió cancelarla.\n",
      );
    },
    run: async ({ home }) => {
      const { consolidateDay, loadReplacements } = await import("../src/memory-auto.ts");
      const report = await consolidateDay("2026-12-12");
      const memory = await readFile(join(home, "MEMORY.md"), "utf8");
      const replacements = await loadReplacements();
      const ok =
        report.replacements.length >= 1 &&
        !memory.includes("sigue activa por 149") &&
        replacements.some(r => r.old.includes("Audible") && r.new.includes("Audible"));
      if (!ok) {
        throw new Error(
          `esperado reemplazo registrado y viejo fuera; obtenido reemplazos=${report.replacements.length}, memoria="${memory.trim()}"`,
        );
      }
      return {
        expected: "viejo fuera de MEMORY.md, reemplazo en replacements.json",
        obtained: `${report.replacements.length} reemplazo(s) registrado(s)`,
      };
    },
  },
];

// Pruebas capa 3 (memoria automática). Correr con AGENT_HOME temporal.
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { HOME } from "./tools.ts";
import { MockProvider } from "./provider.ts";
import {
  tfidfSearch,
  semanticSearch,
  consolidateDay,
  contradicts,
  upsertEntity,
  loadReplacements,
  memoryAutoNamespace,
} from "./memory-auto.ts";

let failures = 0;
function check(name: string, ok: boolean) {
  console.log(`${ok ? "✓" : "✗"} ${name}`);
  if (!ok) failures++;
}

await mkdir(join(HOME, "memory"), { recursive: true });
await writeFile(
  join(HOME, "MEMORY.md"),
  "# Memoria\n- Hector trabaja en Bodesa y evalúa GPUs para IA.\n- La suscripción de Audible sigue activa por 149 pesos.\n",
);
await writeFile(
  join(HOME, "memory", "2026-12-12.md"),
  "# 2026-12-12\n- Hector decidió que los videos siempre van como no creados para niños.\n- Ya no sigue activa la suscripción de Audible: Hector decidió cancelarla.\n- Nota efímera sobre el clima de hoy.\n",
);

// TF-IDF con citas
const hits = await tfidfSearch("GPUs Bodesa inteligencia artificial");
check("TF-IDF encuentra con cita archivo:línea", hits.length > 0 && hits[0].file.endsWith("MEMORY.md") && hits[0].line >= 2);
const semantic = await semanticSearch("videos niños");
check("sin clave de embeddings usa TF-IDF local", semantic.method.includes("tf-idf") && semantic.hits.length > 0);

// Contradicciones
check("contradicción por negación", contradicts("La suscripción sigue activa", "Ya no sigue activa la suscripción"));
check("sin contradicción en temas distintos", !contradicts("Hector vive en Colima", "El precio del dólar subió"));

// Consolidación con proveedor mock
const provider = new MockProvider([{ text: "Resumen del día: decisiones de ANIEDUCANDO y Audible.", toolCalls: [] }]);
const report = await consolidateDay("2026-12-12", provider);
check("consolidación resume con proveedor", report.summary.includes("Resumen del día"));
check("consolidación promueve hechos durables", report.promoted.length >= 1);
const memory = await readFile(join(HOME, "MEMORY.md"), "utf8");
check("hecho promovido quedó en MEMORY.md", memory.includes("no creados para niños"));
check("nota efímera no se promueve", !memory.includes("clima de hoy"));
const replacements = await loadReplacements();
check("reemplazo registrado con viejo y nuevo", replacements.length >= 1 && replacements[0].old.includes("Audible") && replacements[0].new.includes("Audible"));
check("MEMORY.md ya no trae la versión vieja", !memory.includes("sigue activa por 149"));

// Personas y grupos con índice
await upsertEntity("people", "Daniela Lara", "Contacto de Amazon para facturación electrónica.");
await upsertEntity("groups", "Bodesa", "Empresa de Hector, ~4000 trabajadores.");
const peopleIndex = await readFile(join(HOME, "memory", "people", "INDEX.md"), "utf8");
check("índice de personas actualizado", peopleIndex.includes("Daniela Lara") && peopleIndex.includes("daniela-lara.md"));
const groupsIndex = await readFile(join(HOME, "memory", "groups", "INDEX.md"), "utf8");
check("índice de grupos actualizado", groupsIndex.includes("Bodesa"));

// Namespace
const ns = memoryAutoNamespace(provider);
const search = await ns.tools.find(t => t.name === "memory_search")!.run({ query: "Daniela Amazon" });
check("memory_search busca también en personas", search.includes("Daniela"));

console.log(failures === 0 ? "\nCAPA 3: TODAS LAS PRUEBAS PASARON" : `\nCAPA 3: ${failures} FALLOS`);
process.exit(failures === 0 ? 0 : 1);

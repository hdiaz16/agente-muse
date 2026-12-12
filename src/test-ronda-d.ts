// Pruebas ronda D (memoria e inteligencia): embeddings locales,
// búsqueda semántica vs keyword, calidad de memoria (recuerdo con citas,
// contradicción, olvido/expiración) y banco de evaluaciones.
// Correr con AGENT_HOME temporal. Sin claves reales: la API de embeddings
// se prueba con fetch mock y el error claro sin clave.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { HOME } from "./tools.ts";
import { appendDailyNote, recall } from "./memory.ts";
import {
  tfidfSearch,
  semanticSearch,
  consolidateDay,
  loadReplacements,
  forgetMemory,
  expireMemory,
} from "./memory-auto.ts";
import {
  LocalEmbedder,
  apiEmbeddings,
  buildEmbeddingIndex,
  cosineSimilarity,
  embeddingIndexFile,
  extractFeatures,
  localSemanticSearch,
  stem,
  truncatedSvd,
} from "./embeddings.ts";
import { runEval, formatEvalReport } from "./eval.ts";

let failures = 0;
let total = 0;
function check(name: string, ok: boolean) {
  total++;
  console.log(`${ok ? "✓" : "✗"} ${name}`);
  if (!ok) failures++;
}
await mkdir(join(HOME, "memory"), { recursive: true });

// --- Embeddings locales: piezas ---------------------------------------------
check("stem junta variantes (cancelación/cancelar)", stem("cancelación") === stem("cancelar") || stem("cancelaciones") === stem("cancelado"));
check("features incluyen concepto de sinónimo", extractFeatures("mi coche").has("concept:vehiculo") && extractFeatures("un automóvil").has("concept:vehiculo"));
const embedder = new LocalEmbedder().fit([
  "Hector tiene un coche rojo",
  "La suscripción de Audible sigue activa",
  "Los videos se publican en YouTube",
]);
const vCoche = embedder.embed("coche rojo");
const vAuto = embedder.embed("automóvil colorado");
const vAudible = embedder.embed("membresía de Audible");
check("coseno sinónimo > coseno tema distinto", cosineSimilarity(vCoche, vAuto) > cosineSimilarity(vCoche, vAudible));
check("vector normalizado", Math.abs(Math.sqrt(vCoche.reduce((s, x) => s + x * x, 0)) - 1) < 1e-6);

// SVD truncada a mano: reconstruye una matriz de rango bajo.
const lowRank = [
  [2, 0, 1],
  [0, 3, 0],
  [2, 0, 1],
  [0, 3, 0],
];
const { u, sigma, v } = truncatedSvd(lowRank, 2);
let reconError = 0;
for (let i = 0; i < lowRank.length; i++) {
  for (let j = 0; j < lowRank[0].length; j++) {
    const approx = sigma.reduce((s, sg, k) => s + u[i][k] * sg * v[j][k], 0);
    reconError = Math.max(reconError, Math.abs(approx - lowRank[i][j]));
  }
}
check("SVD truncada reconstruye rango bajo", sigma.length === 2 && reconError < 1e-6);

// Embeddings por API: error claro sin clave, sin fingir vectores.
delete process.env.AGENT_EMBEDDINGS_URL;
delete process.env.AGENT_EMBEDDINGS_KEY;
delete process.env.AGENT_EMBEDDINGS_MODEL;
const savedApiKey = process.env.AGENT_API_KEY;
delete process.env.AGENT_API_KEY;
let apiError = "";
try {
  await apiEmbeddings(["hola"]);
} catch (e: any) {
  apiError = e.message;
}
check("API sin clave da error claro", /no configurados/.test(apiError) && /locales/.test(apiError));
const apiVecs = await apiEmbeddings(["a", "b"], {
  url: "http://mock.local/v1",
  key: "clave-de-prueba",
  model: "mock-embed",
  fetchFn: (async () =>
    new Response(
      JSON.stringify({
        data: [
          { index: 1, embedding: [0, 1] },
          { index: 0, embedding: [1, 0] },
        ],
      }),
      { status: 200 },
    )) as any,
});
check("API con clave (mock) respeta el orden por index", apiVecs[0][0] === 1 && apiVecs[1][1] === 1);
if (savedApiKey) process.env.AGENT_API_KEY = savedApiKey;

// --- Calidad de memoria -------------------------------------------------------
await writeFile(
  join(HOME, "MEMORY.md"),
  "# Memoria\n- Hector tiene un coche rojo guardado en la cochera.\n- La suscripción de Audible sigue activa por 149 pesos.\n- Hector trabaja en Bodesa evaluando GPUs para IA.\n",
);
await appendDailyNote("Hector decidió publicar los videos siempre como no creados para niños.");

// Recuerdo: guardar y recuperar con citas archivo:línea.
const remembered = await recall("coche cochera");
check("recuerdo keyword con cita", remembered.length > 0 && remembered[0].file.endsWith("MEMORY.md") && remembered[0].line === 2);
const semantic = await semanticSearch("automóvil");
check(
  "semanticSearch sin clave usa embeddings locales con cita",
  semantic.method.includes("embeddings locales") &&
    semantic.hits[0]?.text.includes("coche rojo") &&
    semantic.hits[0]?.line === 2,
);

// Semántica mejor que keyword en sinónimos/paráfrasis simples.
check("keyword no encuentra el sinónimo automóvil", (await tfidfSearch("automóvil")).length === 0);
const paraphrase = await localSemanticSearch("quiero dar de baja mi membresía");
check(
  "paráfrasis encuentra la suscripción",
  paraphrase.hits.some(h => h.text.includes("Audible")),
);
const job = await localSemanticSearch("empleo de Hector");
check("sinónimo empleo encuentra el trabajo", job.hits[0]?.text.includes("Bodesa") ?? false);

// Índice persistente: se guarda y se reusa si el corpus no cambió.
check("índice de embeddings persistido en home/", existsSync(embeddingIndexFile()));
const reused = await buildEmbeddingIndex();
check("índice se reusa con la misma huella", reused.reused === true);
const forced = await buildEmbeddingIndex({ force: true });
check("índice forzado se reconstruye", forced.reused === false && forced.index.docs.length >= 4);

// Contradicción: el hecho nuevo reemplaza al viejo y queda registro.
const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/Mexico_City" });
await writeFile(
  join(HOME, "memory", `${today}.md`),
  `# ${today}\n- Ya no sigue activa la suscripción de Audible: Hector decidió cancelarla.\n`,
);
const consolidation = await consolidateDay(today);
const memoryAfter = await readFile(join(HOME, "MEMORY.md"), "utf8");
check("contradicción: viejo fuera, nuevo dentro", !memoryAfter.includes("sigue activa por 149") && memoryAfter.includes("cancelarla"));
check("contradicción: reemplazo registrado", consolidation.replacements.length >= 1 && (await loadReplacements()).some(r => r.old.includes("Audible") && r.new.includes("cancelarla")));
const afterContradiction = await localSemanticSearch("suscripción Audible activa");
check(
  "tras contradicción ya no se recuerda la versión vieja",
  !afterContradiction.hits.some(h => h.text.includes("149 pesos")),
);

// Olvido explícito: borrar y que ya no se recuerde (ni keyword ni semántico).
const forgotten = await forgetMemory(/coche rojo/);
check("forgetMemory borra la línea", forgotten.removed.length === 1);
check("olvidado ya no aparece en recall", (await recall("coche cochera")).length === 0);
check(
  "olvidado ya no aparece en semántico",
  !(await localSemanticSearch("automóvil rojo")).hits.some(h => h.text.includes("coche")),
);
check(
  "olvido queda registrado",
  (await loadReplacements()).some(r => r.new === "(olvidado)"),
);

// Expiración: notas diarias viejas se borran; MEMORY.md nunca expira sola.
await writeFile(join(HOME, "memory", "2020-01-01.md"), "# 2020-01-01\n- Nota viejísima sobre un viaje a la playa.\n");
check("nota vieja se recuerda antes de expirar", (await recall("viaje playa")).length > 0);
const expired = await expireMemory(30, new Date("2026-12-12T12:00:00Z"));
check("expireMemory borra la nota vieja", expired.expiredFiles.some(f => f.endsWith("2020-01-01.md")));
check("expirada ya no se recuerda", (await recall("viaje playa")).length === 0);
check("MEMORY.md sobrevive a la expiración", existsSync(join(HOME, "MEMORY.md")));

// --- Banco de evaluaciones ------------------------------------------------------
const report = await runEval();
check(`eval: casos dorados sin regresiones (${report.passed}/${report.results.length})`, report.failed === 0 && report.results.length >= 14);
const broken = await runEval([
  {
    id: "caso-roto-a-proposito",
    description: "debe marcarse como regresión",
    script: [{ text: "respuesta real", toolCalls: [] }],
    prompt: "hola",
    expect: { finalIncludes: ["texto que no viene"] },
  },
]);
check("eval detecta regresión y la reporta", broken.failed === 1 && formatEvalReport(broken).includes("esperado:") && formatEvalReport(broken).includes("obtenido:"));

console.log(
  failures === 0
    ? `\nRONDA D: TODAS LAS PRUEBAS PASARON (${total}/${total})`
    : `\nRONDA D: ${failures} FALLOS de ${total}`,
);
process.exit(failures === 0 ? 0 : 1);

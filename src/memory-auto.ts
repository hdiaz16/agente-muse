// Memoria automática (capa 3): consolidación (resumen del día, promoción a
// MEMORY.md, contradicciones con registro de reemplazos), mapa de personas
// y grupos con índice, y búsqueda TF-IDF local con citas. Embeddings por
// API opcionales si hay clave (AGENT_EMBEDDINGS_URL/KEY/MODEL).
import { readFile, writeFile, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { HOME, type Namespace } from "./tools.ts";
import { todayStamp, type RecallHit } from "./memory.ts";
import type { Provider } from "./provider.ts";

const STOP = new Set(
  "de la el en y a los del se las por un para con no una su al es lo como más pero sus le ya o este sí porque esta entre cuando muy sin sobre también me hasta hay donde quien desde todo nos durante uno ni contra otros ese eso ante ellos esto mí antes algunos qué unos yo otro otras otra él tanto esa estos mucho quienes nada muchos cual poco ella estar estas algunas algo nosotros mi mis tú te ti tu tus ellas nosotras vosotros vosotras os mío mía tuyo the and for with that this from are was were has have had not but".split(
    " ",
  ),
);

export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .split(/[^a-z0-9]+/)
    .filter(w => w.length > 2 && !STOP.has(w));
}

export interface MemoryDoc {
  file: string;
  line: number;
  text: string;
  tokens: string[];
}

export async function collectDocs(): Promise<MemoryDoc[]> {
  const files: string[] = [join(HOME, "MEMORY.md")];
  const daily = await readdir(join(HOME, "memory")).catch(() => [] as string[]);
  for (const f of daily.filter(f => f.endsWith(".md"))) files.push(join(HOME, "memory", f));
  for (const sub of ["people", "groups"]) {
    const dir = join(HOME, "memory", sub);
    const entries = await readdir(dir).catch(() => [] as string[]);
    for (const f of entries.filter(f => f.endsWith(".md") && f !== "INDEX.md")) {
      files.push(join(dir, f));
    }
  }
  const docs: MemoryDoc[] = [];
  for (const file of files) {
    const content = await readFile(file, "utf8").catch(() => "");
    content.split("\n").forEach((line, i) => {
      const text = line.trim().replace(/^#+\s*/, "");
      if (text.length > 3) {
        docs.push({ file, line: i + 1, text, tokens: tokenize(text) });
      }
    });
  }
  return docs;
}

// TF-IDF clásico sobre líneas de memoria; devuelve citas archivo:línea.
export async function tfidfSearch(query: string, limit = 10): Promise<RecallHit[]> {
  const docs = await collectDocs();
  if (!docs.length) return [];
  const df = new Map<string, number>();
  for (const doc of docs) {
    for (const t of new Set(doc.tokens)) df.set(t, (df.get(t) ?? 0) + 1);
  }
  const idf = (t: string) => Math.log(1 + docs.length / (1 + (df.get(t) ?? 0)));
  const qTokens = tokenize(query);
  const hits: RecallHit[] = [];
  for (const doc of docs) {
    let score = 0;
    for (const t of qTokens) {
      const tf = doc.tokens.filter(x => x === t).length;
      if (tf) score += (1 + Math.log(tf)) * idf(t);
    }
    if (score > 0) hits.push({ file: doc.file, line: doc.line, text: doc.text, score });
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}

// Embeddings opcionales: solo si hay clave; si no, TF-IDF (sin fingir).
export async function semanticSearch(
  query: string,
  limit = 10,
  fetchFn: typeof fetch = fetch,
): Promise<{ hits: RecallHit[]; method: string }> {
  const url = process.env.AGENT_EMBEDDINGS_URL;
  const key = process.env.AGENT_EMBEDDINGS_KEY ?? process.env.AGENT_API_KEY;
  const model = process.env.AGENT_EMBEDDINGS_MODEL;
  if (!url || !key || !model) {
    // Sin clave: embeddings locales (hashing + tf-idf, ronda D) que
    // complementan al TF-IDF de palabras exactas con sinónimos/paráfrasis.
    // Import dinámico para no crear ciclo con embeddings.ts.
    try {
      const { localSemanticSearch } = await import("./embeddings.ts");
      const local = await localSemanticSearch(query, limit);
      if (local.hits.length) return local;
    } catch {}
    return { hits: await tfidfSearch(query, limit), method: "tf-idf local" };
  }
  const docs = await collectDocs();
  const embed = async (inputs: string[]): Promise<number[][]> => {
    const res = await fetchFn(`${url.replace(/\/$/, "")}/embeddings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({ model, input: inputs }),
    });
    if (!res.ok) throw new Error(`Embeddings ${res.status}`);
    const data: any = await res.json();
    return data.data.map((d: any) => d.embedding);
  };
  const [qVec, ...docVecs] = await embed([query, ...docs.map(d => d.text)]);
  const cosine = (a: number[], b: number[]) => {
    const dot = a.reduce((s, v, i) => s + v * (b[i] ?? 0), 0);
    const norm = (v: number[]) => Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
    return dot / (norm(a) * norm(b));
  };
  const hits = docs
    .map((d, i) => ({ file: d.file, line: d.line, text: d.text, score: cosine(qVec, docVecs[i]) }))
    .filter(h => h.score > 0.2)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
  return { hits, method: `embeddings (${model})` };
}

// --- Consolidación -------------------------------------------------------

export interface Replacement {
  at: string;
  old: string;
  new: string;
  reason: string;
}

const replacementsFile = () => join(HOME, "memory", "replacements.json");

export async function loadReplacements(): Promise<Replacement[]> {
  const raw = await readFile(replacementsFile(), "utf8").catch(() => "[]");
  return JSON.parse(raw);
}

// Detecta contradicción simple: mismo sujeto (primeras palabras clave) con
// negación o valor distinto. Conservador: solo marca, la decisión de
// reemplazar la toma consolidate() con el hecho más reciente.
export function contradicts(a: string, b: string): boolean {
  const ta = new Set(tokenize(a));
  const tb = new Set(tokenize(b));
  const shared = [...ta].filter(t => tb.has(t)).length;
  const overlap = shared / Math.max(1, Math.min(ta.size, tb.size));
  if (overlap < 0.5) return false;
  const negA = /\b(no|nunca|ya no|dejó|dejo|cancel)/i.test(a);
  const negB = /\b(no|nunca|ya no|dejó|dejo|cancel)/i.test(b);
  if (negA !== negB) return true;
  const numsA = a.match(/\d+/g) ?? [];
  const numsB = b.match(/\d+/g) ?? [];
  return numsA.length > 0 && numsB.length > 0 && numsA.join() !== numsB.join();
}

export interface ConsolidationReport {
  date: string;
  summary: string;
  promoted: string[];
  replacements: Replacement[];
}

// Consolida la nota diaria: resume (con proveedor si hay; si no, extractivo),
// promueve hechos durables a MEMORY.md y registra reemplazos por contradicción.
export async function consolidateDay(
  date = todayStamp(),
  provider?: Provider,
): Promise<ConsolidationReport> {
  const notePath = join(HOME, "memory", `${date}.md`);
  const note = await readFile(notePath, "utf8").catch(() => "");
  const facts = note
    .split("\n")
    .map(l => l.replace(/^-\s*/, "").trim())
    .filter(l => l.length > 3 && !l.startsWith("#"));

  let summary: string;
  if (provider && facts.length) {
    const reply = await provider.complete(
      [
        { role: "system", content: "Resume el día en 3-5 líneas, solo hechos, en español." },
        { role: "user", content: facts.join("\n") },
      ],
      [],
    );
    summary = reply.text;
  } else {
    summary = facts.length
      ? `Resumen extractivo ${date}: ${facts.slice(0, 5).join(" · ")}`
      : `Sin notas el ${date}.`;
  }

  // Promoción: hechos que suenan durables y aún no están en MEMORY.md.
  const memoryPath = join(HOME, "MEMORY.md");
  let memory = await readFile(memoryPath, "utf8").catch(() => "# Memoria\n");
  const promoted: string[] = [];
  const newReplacements: Replacement[] = [];
  const memoryLines = memory.split("\n").filter(l => l.startsWith("- "));
  for (const fact of facts) {
    if (!/siempre|nunca|prefiere|vive|trabaja|se llama|regla|decidió|decidio|autorizó|autorizo/i.test(fact)) {
      continue;
    }
    if (memory.includes(fact)) continue;
    const clash = memoryLines.find(l => contradicts(l.replace(/^-\s*/, ""), fact));
    if (clash) {
      const replacement: Replacement = {
        at: new Date().toISOString(),
        old: clash.replace(/^-\s*/, ""),
        new: fact,
        reason: "contradicción detectada en consolidación; gana el hecho más reciente",
      };
      newReplacements.push(replacement);
      memory = memory.replace(clash, `- ${fact}`);
    } else {
      memory = memory.trimEnd() + `\n- ${fact}\n`;
    }
    promoted.push(fact);
  }
  if (promoted.length) await writeFile(memoryPath, memory);
  if (newReplacements.length) {
    const all = [...(await loadReplacements()), ...newReplacements];
    await mkdir(join(HOME, "memory"), { recursive: true });
    await writeFile(replacementsFile(), JSON.stringify(all, null, 2));
  }

  // El resumen queda en la propia nota diaria, marcado.
  if (facts.length && !note.includes("## Resumen consolidado")) {
    await writeFile(notePath, note.trimEnd() + `\n\n## Resumen consolidado\n${summary}\n`);
  }
  return { date, summary, promoted, replacements: newReplacements };
}

// --- Personas y grupos ---------------------------------------------------

const slug = (name: string) =>
  name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

export async function upsertEntity(
  kind: "people" | "groups",
  name: string,
  fact: string,
): Promise<string> {
  const dir = join(HOME, "memory", kind);
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${slug(name)}.md`);
  const current = await readFile(path, "utf8").catch(() => `# ${name}\n`);
  if (!current.includes(fact)) {
    await writeFile(path, current.trimEnd() + `\n- ${fact}\n`);
  }
  await rebuildIndex(kind);
  return path;
}

export async function rebuildIndex(kind: "people" | "groups"): Promise<string> {
  const dir = join(HOME, "memory", kind);
  await mkdir(dir, { recursive: true });
  const files = (await readdir(dir)).filter(f => f.endsWith(".md") && f !== "INDEX.md");
  const lines: string[] = [`# Índice de ${kind === "people" ? "personas" : "grupos"}`, ""];
  for (const f of files.sort()) {
    const content = await readFile(join(dir, f), "utf8");
    const title = content.match(/^#\s*(.+)$/m)?.[1] ?? f;
    const firstFact = content.split("\n").find(l => l.startsWith("- "))?.replace(/^-\s*/, "") ?? "";
    lines.push(`- **${title}** — \`${f}\` — ${firstFact}`);
  }
  const index = lines.join("\n") + "\n";
  await writeFile(join(dir, "INDEX.md"), index);
  return index;
}

export function memoryAutoNamespace(provider?: Provider): Namespace {
  const str = { type: "string" } as const;
  return {
    name: "memory_auto",
    description: "Memoria automática: búsqueda semántica local (embeddings hashing+tf-idf; por API si hay clave) con citas, consolidación, personas/grupos",
    tools: [
      {
        name: "memory_search",
        description: "Busca en toda la memoria (embeddings locales sin clave; por API si hay clave) con citas archivo:línea",
        parameters: { type: "object", properties: { query: str }, required: ["query"] },
        run: async ({ query }) => {
          const { hits, method } = await semanticSearch(query);
          return hits.length
            ? `[${method}]\n` +
                hits.map(h => `${h.file}:${h.line} (${h.score.toFixed(2)}): ${h.text}`).join("\n")
            : `(sin recuerdos para "${query}", método ${method})`;
        },
      },
      {
        name: "memory_consolidate",
        description: "Consolida la nota diaria: resumen, promoción a MEMORY.md, reemplazos",
        parameters: { type: "object", properties: { date: str } },
        run: async ({ date }) => {
          const r = await consolidateDay(date ?? todayStamp(), provider);
          return [
            r.summary,
            `Promovidos: ${r.promoted.length}`,
            `Reemplazos: ${r.replacements.length}`,
          ].join("\n");
        },
      },
      {
        name: "person_note",
        description: "Guarda un hecho en la página de una persona y actualiza el índice",
        parameters: {
          type: "object",
          properties: { name: str, fact: str },
          required: ["name", "fact"],
        },
        run: async ({ name, fact }) => `Guardado en ${await upsertEntity("people", name, fact)}`,
      },
      {
        name: "group_note",
        description: "Guarda un hecho en la página de un grupo y actualiza el índice",
        parameters: {
          type: "object",
          properties: { name: str, fact: str },
          required: ["name", "fact"],
        },
        run: async ({ name, fact }) => `Guardado en ${await upsertEntity("groups", name, fact)}`,
      },
    ],
  };
}

// --- Olvido y expiración (ronda D) ---------------------------------------
// Borrar de verdad: quita las líneas que coinciden de MEMORY.md, notas
// diarias y páginas de personas/grupos, y deja registro del olvido en
// replacements.json (qué se olvidó y cuándo, sin conservar el contenido
// en la memoria activa). El índice de embeddings se invalida solo por
// huella en la siguiente búsqueda.
export async function forgetMemory(
  pattern: string | RegExp,
): Promise<{ removed: { file: string; text: string }[] }> {
  const re = typeof pattern === "string" ? new RegExp(pattern, "i") : pattern;
  const files: string[] = [join(HOME, "MEMORY.md")];
  const daily = await readdir(join(HOME, "memory")).catch(() => [] as string[]);
  for (const f of daily.filter(f => f.endsWith(".md"))) files.push(join(HOME, "memory", f));
  for (const sub of ["people", "groups"]) {
    const dir = join(HOME, "memory", sub);
    const entries = await readdir(dir).catch(() => [] as string[]);
    for (const f of entries.filter(f => f.endsWith(".md") && f !== "INDEX.md")) {
      files.push(join(dir, f));
    }
  }
  const removed: { file: string; text: string }[] = [];
  for (const file of files) {
    const content = await readFile(file, "utf8").catch(() => null);
    if (content === null) continue;
    const kept: string[] = [];
    for (const line of content.split("\n")) {
      if (line.trim().startsWith("-") && re.test(line)) {
        removed.push({ file, text: line.replace(/^-\s*/, "").trim() });
      } else {
        kept.push(line);
      }
    }
    if (kept.length !== content.split("\n").length) {
      await writeFile(file, kept.join("\n"));
    }
  }
  if (removed.length) {
    const record: Replacement = {
      at: new Date().toISOString(),
      old: removed.map(r => r.text).join(" · "),
      new: "(olvidado)",
      reason: `olvido explícito: ${removed.length} línea(s) borradas de la memoria activa`,
    };
    const all = [...(await loadReplacements()), record];
    await mkdir(join(HOME, "memory"), { recursive: true });
    await writeFile(replacementsFile(), JSON.stringify(all, null, 2));
  }
  return { removed };
}

// Expiración: borra notas diarias (AAAA-MM-DD.md) más viejas que maxAgeDays.
// MEMORY.md y personas/grupos nunca expiran solos: son memoria curada.
export async function expireMemory(
  maxAgeDays: number,
  now = new Date(),
): Promise<{ expiredFiles: string[] }> {
  const dir = join(HOME, "memory");
  const entries = await readdir(dir).catch(() => [] as string[]);
  const expiredFiles: string[] = [];
  for (const f of entries) {
    const m = f.match(/^(\d{4}-\d{2}-\d{2})\.md$/);
    if (!m) continue;
    const ageDays = (now.getTime() - new Date(`${m[1]}T12:00:00Z`).getTime()) / 86_400_000;
    if (ageDays > maxAgeDays) {
      await rm(join(dir, f));
      expiredFiles.push(join(dir, f));
    }
  }
  return { expiredFiles };
}

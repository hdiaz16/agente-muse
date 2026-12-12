import { readFile, writeFile, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { HOME, type Namespace } from "./tools.ts";

// Memoria profunda: notas diarias + búsqueda por palabras clave sobre
// MEMORY.md y home/memory/*.md. Sin embeddings: simple y auditable.
export function todayStamp(now = new Date()): string {
  return now.toLocaleDateString("en-CA", { timeZone: "America/Mexico_City" }); // AAAA-MM-DD
}

export async function appendDailyNote(text: string, now = new Date()): Promise<string> {
  const dir = join(HOME, "memory");
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${todayStamp(now)}.md`);
  const current = await readFile(path, "utf8").catch(() => `# ${todayStamp(now)}\n`);
  await writeFile(path, current.trimEnd() + `\n- ${text}\n`);
  return path;
}

export interface RecallHit {
  file: string;
  line: number;
  text: string;
  score: number;
}

export async function recall(query: string, limit = 10): Promise<RecallHit[]> {
  const words = query.toLowerCase().split(/\W+/).filter(w => w.length > 2);
  const files: string[] = [join(HOME, "MEMORY.md")];
  const daily = await readdir(join(HOME, "memory")).catch(() => [] as string[]);
  for (const f of daily.filter(f => f.endsWith(".md"))) files.push(join(HOME, "memory", f));

  const hits: RecallHit[] = [];
  for (const file of files) {
    const content = await readFile(file, "utf8").catch(() => "");
    content.split("\n").forEach((line, i) => {
      const lower = line.toLowerCase();
      const score = words.filter(w => lower.includes(w)).length;
      if (score > 0) hits.push({ file, line: i + 1, text: line.trim(), score });
    });
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}

export function memoryNamespace(): Namespace {
  return {
    name: "memory",
    description: "Memoria profunda: buscar recuerdos y notas diarias",
    tools: [
      {
        name: "recall",
        description: "Busca en la memoria (MEMORY.md + notas diarias) por palabras clave",
        parameters: {
          type: "object",
          properties: { query: { type: "string" } },
          required: ["query"],
        },
        run: async ({ query }) => {
          const hits = await recall(query);
          return hits.length
            ? hits.map(h => `${h.file}:${h.line}: ${h.text}`).join("\n")
            : `(sin recuerdos para "${query}")`;
        },
      },
      {
        name: "daily_note",
        description: "Agrega una nota a la nota diaria de hoy (home/memory/AAAA-MM-DD.md)",
        parameters: {
          type: "object",
          properties: { text: { type: "string" } },
          required: ["text"],
        },
        run: async ({ text }) => `Nota guardada en ${await appendDailyNote(text)}`,
      },
    ],
  };
}

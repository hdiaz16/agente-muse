import { readFile, writeFile, mkdir, readdir } from "node:fs/promises";
import { exec } from "node:child_process";
import { promisify } from "node:util";
import { join, dirname } from "node:path";
import type { ToolSchema } from "./provider.ts";

const execAsync = promisify(exec);
export const HOME = process.env.AGENT_HOME ?? join(import.meta.dir, "..", "home");
export const SKILLS_DIR = join(import.meta.dir, "..", "skills");

export interface Tool extends ToolSchema {
  consequential?: boolean; // requiere aprobación del usuario
  run(args: Record<string, any>): Promise<string>;
}

export interface Namespace {
  name: string;
  description: string;
  tools: Tool[];
}

// Registro con carga diferida: solo los namespaces cargados
// pagan tokens en cada ronda del loop.
export class ToolRegistry {
  private namespaces = new Map<string, Namespace>();
  loaded = new Set<string>(["core"]);

  register(ns: Namespace) {
    this.namespaces.set(ns.name, ns);
  }
  catalog(): string {
    return [...this.namespaces.values()]
      .map(ns => `- ${ns.name}: ${ns.description}${this.loaded.has(ns.name) ? " (cargado)" : ""}`)
      .join("\n");
  }
  activeSchemas(): ToolSchema[] {
    const schemas = [...this.loaded].flatMap(
      name => this.namespaces.get(name)?.tools ?? [],
    );
    return [...schemas, loadNamespaceSchema];
  }
  find(name: string): Tool | undefined {
    for (const ns of this.namespaces.values()) {
      const t = ns.tools.find(t => t.name === name);
      if (t) return t;
    }
  }
}

const loadNamespaceSchema: ToolSchema = {
  name: "load_tool_namespace",
  description: "Carga los esquemas completos de un grupo de herramientas",
  parameters: {
    type: "object",
    properties: { paths: { type: "array", items: { type: "string" } } },
    required: ["paths"],
  },
};

export function coreNamespace(): Namespace {
  return {
  name: "core",
  description: "Archivos, terminal, memoria y skills",
  tools: [
    {
      name: "read_file",
      description: "Lee un archivo de texto",
      parameters: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
      run: async ({ path }) => readFile(path, "utf8"),
    },
    {
      name: "write_file",
      description: "Escribe un archivo de texto (crea carpetas)",
      parameters: {
        type: "object",
        properties: { path: { type: "string" }, content: { type: "string" } },
        required: ["path", "content"],
      },
      run: async ({ path, content }) => {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, content);
        return `Escrito ${path} (${content.length} caracteres)`;
      },
    },
    {
      name: "exec",
      description: "Ejecuta un comando de shell y devuelve la salida",
      consequential: true,
      parameters: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
      },
      run: async ({ command }) => {
        const { stdout, stderr } = await execAsync(command, { timeout: 30_000 });
        return (stdout + stderr).slice(0, 8_000) || "(sin salida)";
      },
    },
    {
      name: "remember",
      description: "Guarda un hecho durable en la memoria curada (MEMORY.md)",
      parameters: {
        type: "object",
        properties: { fact: { type: "string" } },
        required: ["fact"],
      },
      run: async ({ fact }) => {
        const path = join(HOME, "MEMORY.md");
        const current = await readFile(path, "utf8").catch(() => "# Memoria\n");
        await writeFile(path, current.trimEnd() + `\n- ${fact}\n`);
        const { appendDailyNote } = await import("./memory.ts");
        await appendDailyNote(fact).catch(() => {});
        return "Guardado en memoria y en la nota diaria.";
      },
    },
    {
      name: "load_skill",
      description: "Lee el playbook completo de una skill antes de usarla",
      parameters: {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
      },
      run: async ({ name }) => readFile(join(SKILLS_DIR, name, "SKILL.md"), "utf8"),
    },
  ],
  };
}

export async function skillCatalog(): Promise<string> {
  const dirs = await readdir(SKILLS_DIR).catch(() => [] as string[]);
  const lines: string[] = [];
  for (const d of dirs) {
    const yaml = await readFile(join(SKILLS_DIR, d, "skill.yaml"), "utf8").catch(() => "");
    const desc = yaml.match(/description:\s*"?([^"\n]+)"?/)?.[1] ?? "";
    lines.push(`- ${d}: ${desc}`);
  }
  return lines.join("\n") || "(sin skills)";
}

export function defaultRegistry(): ToolRegistry {
  const r = new ToolRegistry();
  r.register(coreNamespace());
  return r;
}

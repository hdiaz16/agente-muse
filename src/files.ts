import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Namespace } from "./tools.ts";

const MAX_ENTRIES = 200;
const MAX_MATCHES = 100;
const SKIP_DIRS = new Set(["node_modules", ".git", ".cache"]);

async function walk(dir: string, depth: number, out: string[]): Promise<void> {
  if (depth < 0 || out.length >= 2_000) return;
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) await walk(p, depth - 1, out);
    } else if (e.isFile()) {
      out.push(p);
    }
  }
}

export function filesNamespace(): Namespace {
  return {
    name: "files",
    description: "Explorar carpetas y buscar texto en archivos (grep)",
    tools: [
      {
        name: "list_dir",
        description: "Lista una carpeta (recursivo opcional, con recorte)",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string" },
            recursive: { type: "boolean" },
          },
          required: ["path"],
        },
        run: async ({ path, recursive }) => {
          if (recursive) {
            const files: string[] = [];
            await walk(path, 4, files);
            const shown = files.slice(0, MAX_ENTRIES);
            return shown.join("\n") +
              (files.length > MAX_ENTRIES ? `\n… (${files.length - MAX_ENTRIES} más, recortado)` : "");
          }
          const entries = await readdir(path, { withFileTypes: true });
          const lines: string[] = [];
          for (const e of entries.slice(0, MAX_ENTRIES)) {
            const info = e.isFile() ? await stat(join(path, e.name)).catch(() => null) : null;
            lines.push(`${e.isDirectory() ? "📁" : "📄"} ${e.name}${info ? ` (${info.size} B)` : ""}`);
          }
          return lines.join("\n") || "(carpeta vacía)";
        },
      },
      {
        name: "search_text",
        description: "Busca texto (grep) en archivos de una carpeta; devuelve archivo:línea con recorte",
        parameters: {
          type: "object",
          properties: {
            path: { type: "string" },
            query: { type: "string" },
          },
          required: ["path", "query"],
        },
        run: async ({ path, query }) => {
          const files: string[] = [];
          const info = await stat(path).catch(() => null);
          if (!info) throw new Error(`No existe ${path}`);
          if (info.isFile()) files.push(path);
          else await walk(path, 5, files);

          const needle = query.toLowerCase();
          const matches: string[] = [];
          for (const f of files) {
            if (matches.length >= MAX_MATCHES) break;
            const content = await readFile(f, "utf8").catch(() => "");
            if (!content || content.includes("\0")) continue; // binarios fuera
            const lines = content.split("\n");
            for (let i = 0; i < lines.length; i++) {
              if (lines[i].toLowerCase().includes(needle)) {
                matches.push(`${f}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
                if (matches.length >= MAX_MATCHES) break;
              }
            }
          }
          return matches.join("\n") || `(sin coincidencias para "${query}")`;
        },
      },
    ],
  };
}

import { readFile, writeFile, mkdir, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { HOME, type Namespace } from "./tools.ts";
import type { FetchFn } from "./web.ts";

// Hooks: vigilan un archivo/carpeta o una URL y despiertan al agente
// solo si el contenido cambió (hash SHA-256). Persistidos en home/hooks.json.
export interface Hook {
  id: string;
  kind: "file" | "url";
  target: string;
  intervalMinutes: number;
  enabled: boolean;
  lastHash?: string;
  lastCheck?: string;
}

const hash = (s: string) => createHash("sha256").update(s).digest("hex");

export class HookWatcher {
  private file: string;
  hooks: Hook[] = [];

  constructor(
    file = join(HOME, "hooks.json"),
    private fetchFn: FetchFn = fetch,
  ) {
    this.file = file;
  }

  async load(): Promise<void> {
    const raw = await readFile(this.file, "utf8").catch(() => '{"hooks":[]}');
    this.hooks = JSON.parse(raw).hooks ?? [];
  }

  async save(): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    await writeFile(this.file, JSON.stringify({ hooks: this.hooks }, null, 2));
  }

  async create(hook: Omit<Hook, "id" | "enabled">): Promise<Hook> {
    const full: Hook = {
      ...hook,
      id: `hook-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      enabled: true,
    };
    full.lastHash = await this.currentHash(full).catch(() => undefined);
    this.hooks.push(full);
    await this.save();
    return full;
  }

  async remove(id: string): Promise<boolean> {
    const before = this.hooks.length;
    this.hooks = this.hooks.filter(h => h.id !== id);
    if (this.hooks.length !== before) await this.save();
    return this.hooks.length !== before;
  }

  private async currentHash(hook: Hook): Promise<string> {
    if (hook.kind === "url") {
      const res = await this.fetchFn(hook.target);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return hash(await res.text());
    }
    const info = await stat(hook.target);
    if (info.isDirectory()) {
      // Carpeta: hash de nombres + tamaños + fechas de modificación.
      const { readdir } = await import("node:fs/promises");
      const entries = await readdir(hook.target, { withFileTypes: true });
      const parts: string[] = [];
      for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        const s = await stat(join(hook.target, e.name)).catch(() => null);
        parts.push(`${e.name}:${s?.size ?? 0}:${s?.mtimeMs ?? 0}`);
      }
      return hash(parts.join("|"));
    }
    return hash(await readFile(hook.target, "utf8"));
  }

  // Revisa los hooks vencidos; devuelve solo los que cambiaron.
  async check(now = new Date()): Promise<Hook[]> {
    const changed: Hook[] = [];
    for (const hook of this.hooks) {
      if (!hook.enabled) continue;
      if (
        hook.lastCheck &&
        now.getTime() - new Date(hook.lastCheck).getTime() < hook.intervalMinutes * 60_000
      ) {
        continue;
      }
      hook.lastCheck = now.toISOString();
      const current = await this.currentHash(hook).catch(() => null);
      if (current && hook.lastHash && current !== hook.lastHash) changed.push(hook);
      if (current) hook.lastHash = current;
    }
    await this.save();
    return changed;
  }
}

export function hooksNamespace(watcher: HookWatcher): Namespace {
  return {
    name: "hooks",
    description: "Vigilancia por eventos: archivo/carpeta o URL, avisa solo si cambia",
    tools: [
      {
        name: "hook_list",
        description: "Lista los hooks de vigilancia",
        parameters: { type: "object", properties: {} },
        run: async () =>
          watcher.hooks.length
            ? watcher.hooks
                .map(h => `${h.id} | ${h.kind} ${h.target} | cada ${h.intervalMinutes} min | ${h.enabled ? "activo" : "inactivo"}`)
                .join("\n")
            : "(sin hooks)",
      },
      {
        name: "hook_create",
        description: "Crea un hook que vigila un archivo/carpeta o URL y avisa si cambia",
        consequential: true,
        parameters: {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["file", "url"] },
            target: { type: "string" },
            intervalMinutes: { type: "number" },
          },
          required: ["kind", "target"],
        },
        run: async args => {
          const hook = await watcher.create({
            kind: args.kind,
            target: args.target,
            intervalMinutes: args.intervalMinutes ?? 30,
          });
          return `Hook creado: ${hook.id} vigilando ${hook.target}`;
        },
      },
      {
        name: "hook_delete",
        description: "Borra un hook por id",
        consequential: true,
        parameters: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
        run: async ({ id }) =>
          (await watcher.remove(id)) ? `Hook ${id} borrado.` : `No existe el hook ${id}.`,
      },
    ],
  };
}

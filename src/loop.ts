import { redactDeep } from "./security/adversarial.ts";
import type { Message, Provider, ToolCall } from "./provider.ts";
import {
  buildContext, compactIfNeeded } from "./context.ts";
import type { ToolRegistry } from "./tools.ts";
import {
  redactSecrets } from "./security/redact.ts";
import {
  permissions,
  destinationOf,
  amountOf,
  type PermissionEngine,
} from "./security/permissions.ts";

export type Approver = (call: ToolCall) => Promise<boolean>;

export type AgentEvent =
  | { type: "tool_call"; name: string; args: Record<string, unknown> }
  | { type: "tool_result"; name: string; output: string }
  | { type: "handoff"; text: string }
  | { type: "final"; text: string };

export interface AgentOptions {
  depth?: number; // 0 = principal; sub-agentes hasta profundidad 2
  onEvent?: (event: AgentEvent) => void;
  permissionEngine?: PermissionEngine; // capa 4; por defecto el compartido
}

const MAX_TOOL_CHARS = 8_000;
const MAX_STEPS = 25;

export class Agent {
  history: Message[] = [];
  handoffs: string[] = []; // resultados de fondo esperando integrarse
  pendingDelegates = 0;
  readonly depth: number;
  private onEvent?: (event: AgentEvent) => void;
  private engine: PermissionEngine;

  constructor(
    private provider: Provider,
    private registry: ToolRegistry,
    private approve: Approver,
    options: AgentOptions = {},
  ) {
    this.depth = options.depth ?? 0;
    this.onEvent = options.onEvent;
    this.engine = options.permissionEngine ?? permissions;
  }

  // Un resultado de fondo (sub-agente, hook, tarea programada) llega como
  // handoff: se integra al inicio del siguiente turno, sin interrumpir.
  enqueueHandoff(text: string) {
    this.handoffs.push(text);
    this.onEvent?.({ type: "handoff", text });
  }

  async waitForDelegates(timeoutMs = 60_000): Promise<void> {
    const start = Date.now();
    while (this.pendingDelegates > 0 && Date.now() - start < timeoutMs) {
      await new Promise(r => setTimeout(r, 50));
    }
  }

  async turn(userText: string): Promise<string> {
    if (this.handoffs.length) {
      const joined = this.handoffs.splice(0).join("\n---\n");
      this.history.push({
        role: "user",
        content: `[Resultados de trabajo en fondo]\n${joined}`,
      });
    }
    this.history.push({ role: "user", content: userText });
    this.history = await compactIfNeeded(this.history, this.provider);

    for (let step = 0; step < MAX_STEPS; step++) {
      const context = await buildContext(this.history, this.registry);
      const reply = await this.provider.complete(context, this.registry.activeSchemas());

      if (reply.toolCalls.length === 0) {
        const text = redactSecrets(reply.text);
        this.history.push({ role: "assistant", content: text });
        this.onEvent?.({ type: "final", text });
        return text;
      }

      const results = await Promise.all(reply.toolCalls.map(c => this.execute(c)));
      for (const r of results) {
        this.history.push({
          role: "tool",
          name: r.name,
          content: r.output.slice(0, MAX_TOOL_CHARS),
        });
      }
    }
    return "(Límite de pasos alcanzado; revisa qué quedó pendiente.)";
  }

  private async execute(call: ToolCall): Promise<{ name: string; output: string }> {
    this.onEvent?.({ type: "tool_call", name: call.name, args: redactDeep(call.args) as Record<string, unknown> });
    let result: { name: string; output: string };

    if (call.name === "load_tool_namespace") {
      const paths = (call.args.paths as string[]) ?? [];
      paths.forEach(p => this.registry.loaded.add(p));
      result = { name: call.name, output: `Cargados: ${paths.join(", ")}` };
    } else {
      const tool = this.registry.find(call.name);
      if (!tool) {
        result = { name: call.name, output: `ERROR: herramienta desconocida ${call.name}` };
      } else {
        // Capa 4: permiso fino por acción/destino/monto + auditoría.
        const destination = destinationOf(call.args);
        const amount = amountOf(call.args);
        let allowed = !tool.consequential;
        if (tool.consequential) {
          const decision = this.engine.decide(call.name, destination, amount);
          if (decision === "allow") {
            allowed = true;
            await this.engine.audit({ action: call.name, destination, amount, decision: "allow", detail: "regla vigente" }).catch(() => {});
          } else {
            allowed = await this.approve(call);
            await this.engine
              .audit({ action: call.name, destination, amount, decision: allowed ? "approved" : "rejected" })
              .catch(() => {});
          }
        }
        if (!allowed) {
          result = { name: call.name, output: "Rechazado por el usuario." };
        } else {
          try {
            result = { name: call.name, output: redactSecrets(await tool.run(call.args)) };
          } catch (e: any) {
            result = { name: call.name, output: `ERROR: ${redactSecrets(e.message)}` };
          }
        }
      }
    }
    this.onEvent?.({ type: "tool_result", name: result.name, output: result.output });
    return result;
  }
}

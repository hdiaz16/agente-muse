import type { Message, Provider, ToolCall } from "./provider.ts";
import { buildContext, compactIfNeeded } from "./context.ts";
import type { ToolRegistry } from "./tools.ts";

export type Approver = (call: ToolCall) => Promise<boolean>;

const MAX_TOOL_CHARS = 8_000;
const MAX_STEPS = 25;

export class Agent {
  history: Message[] = [];

  constructor(
    private provider: Provider,
    private registry: ToolRegistry,
    private approve: Approver,
  ) {}

  async turn(userText: string): Promise<string> {
    this.history.push({ role: "user", content: userText });
    this.history = await compactIfNeeded(this.history, this.provider);

    for (let step = 0; step < MAX_STEPS; step++) {
      const context = await buildContext(this.history, this.registry);
      const reply = await this.provider.complete(context, this.registry.activeSchemas());

      if (reply.toolCalls.length === 0) {
        this.history.push({ role: "assistant", content: reply.text });
        return reply.text;
      }

      // Llamadas independientes en paralelo.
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
    // Herramienta meta: cargar un namespace diferido.
    if (call.name === "load_tool_namespace") {
      const paths = (call.args.paths as string[]) ?? [];
      paths.forEach(p => this.registry.loaded.add(p));
      return { name: call.name, output: `Cargados: ${paths.join(", ")}` };
    }
    const tool = this.registry.find(call.name);
    if (!tool) return { name: call.name, output: `ERROR: herramienta desconocida ${call.name}` };

    // Compuerta de aprobación para acciones con consecuencias.
    if (tool.consequential) {
      const ok = await this.approve(call);
      if (!ok) return { name: call.name, output: "Rechazado por el usuario." };
    }
    try {
      return { name: call.name, output: await tool.run(call.args) };
    } catch (e: any) {
      // El error regresa como resultado: el modelo corrige y sigue.
      return { name: call.name, output: `ERROR: ${e.message}` };
    }
  }
}

// Proveedor de modelo: cualquier API compatible con OpenAI
// (Kimi, DeepSeek, OpenAI, Azure Foundry, etc.) + un mock para pruebas.
export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}
export interface ModelReply {
  text: string;
  toolCalls: ToolCall[];
}
export interface Message {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  name?: string;
  toolCalls?: ToolCall[];
}
export interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}
export interface Provider {
  complete(messages: Message[], tools: ToolSchema[]): Promise<ModelReply>;
}

export class OpenAICompatibleProvider implements Provider {
  constructor(
    private baseUrl: string, // p. ej. https://api.moonshot.ai/v1
    private apiKey: string,
    private model: string,
  ) {}

  async complete(messages: Message[], tools: ToolSchema[]): Promise<ModelReply> {
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: this.model,
        messages: messages.map(m => ({
          role: m.role,
          content: m.content,
          ...(m.name ? { name: m.name } : {}),
        })),
        tools: tools.map(t => ({
          type: "function",
          function: { name: t.name, description: t.description, parameters: t.parameters },
        })),
      }),
    });
    if (!res.ok) throw new Error(`Proveedor ${res.status}: ${await res.text()}`);
    const data: any = await res.json();
    const msg = data.choices[0].message;
    return {
      text: msg.content ?? "",
      toolCalls: (msg.tool_calls ?? []).map((c: any) => ({
        id: c.id,
        name: c.function.name,
        args: JSON.parse(c.function.arguments || "{}"),
      })),
    };
  }
}

// Mock determinista para probar el loop sin API key:
// responde con un guion de pasos.
export class MockProvider implements Provider {
  private step = 0;
  constructor(private script: ModelReply[]) {}
  async complete(): Promise<ModelReply> {
    return this.script[Math.min(this.step++, this.script.length - 1)];
  }
}

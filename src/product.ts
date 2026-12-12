// Pulido de producto (capa 6): widgets en el chat web, metas y seguimiento
// con panel, feed personal programado, y voz TTS/STT como interfaz opcional
// por API (sin claves no finge: devuelve error claro de configuración).
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { HOME, type Namespace } from "./tools.ts";

// --- Widgets ---------------------------------------------------------------
// La herramienta show_widget emite un evento que el servidor web reenvía por
// SSE y la interfaz pinta como tarjeta/opciones/lista.
export type Widget =
  | { kind: "card"; title: string; body: string }
  | { kind: "options"; title: string; options: string[] }
  | { kind: "list"; title: string; items: { label: string; detail?: string }[] };

type WidgetSink = (widget: Widget) => void;
let widgetSink: WidgetSink | null = null;
export function setWidgetSink(sink: WidgetSink | null): void {
  widgetSink = sink;
}
export function emitWidget(widget: Widget): boolean {
  if (!widgetSink) return false;
  widgetSink(widget);
  return true;
}

// --- Metas y seguimiento ---------------------------------------------------
export interface Goal {
  id: string;
  title: string;
  status: "active" | "done" | "paused";
  createdAt: string;
  log: { at: string; note: string }[];
}

export class GoalStore {
  private goals: Goal[] = [];
  constructor(private file = join(HOME, "goals.json")) {}

  async load(): Promise<Goal[]> {
    const raw = await readFile(this.file, "utf8").catch(() => '{"goals":[]}');
    this.goals = JSON.parse(raw).goals ?? [];
    return this.goals;
  }
  private async save(): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    await writeFile(this.file, JSON.stringify({ goals: this.goals }, null, 2));
  }
  async create(title: string): Promise<Goal> {
    await this.load();
    const goal: Goal = {
      id: `goal-${Date.now().toString(36)}`,
      title,
      status: "active",
      createdAt: new Date().toISOString(),
      log: [],
    };
    this.goals.push(goal);
    await this.save();
    return goal;
  }
  async logProgress(id: string, note: string): Promise<Goal> {
    await this.load();
    const goal = this.goals.find(g => g.id === id);
    if (!goal) throw new Error(`Meta desconocida: ${id}`);
    goal.log.push({ at: new Date().toISOString(), note });
    await this.save();
    return goal;
  }
  async setStatus(id: string, status: Goal["status"]): Promise<Goal> {
    await this.load();
    const goal = this.goals.find(g => g.id === id);
    if (!goal) throw new Error(`Meta desconocida: ${id}`);
    goal.status = status;
    await this.save();
    return goal;
  }
  async list(): Promise<Goal[]> {
    return this.load();
  }
}

// --- Feed personal ---------------------------------------------------------
// Prompt del usuario en home/FEED_PROMPT.md; cada edición se genera con el
// proveedor (o extractiva sin modelo) y se guarda en home/feed.json.
export interface FeedEdition {
  at: string;
  title: string;
  body: string;
}

export async function feedPrompt(): Promise<string> {
  return readFile(join(HOME, "FEED_PROMPT.md"), "utf8").catch(
    () => "Resumen breve de pendientes y novedades del día.",
  );
}

export async function generateFeedEdition(
  provider?: { complete: (m: any[], t: any[]) => Promise<{ text: string }> },
  context = "",
): Promise<FeedEdition> {
  const prompt = await feedPrompt();
  let body: string;
  if (provider) {
    const reply = await provider.complete(
      [
        { role: "system", content: `Escribe una edición breve del feed personal. Instrucción: ${prompt}` },
        { role: "user", content: context || "(sin contexto adicional)" },
      ],
      [],
    );
    body = reply.text;
  } else {
    body = `Edición sin modelo. Prompt: ${prompt}\n${context}`.trim();
  }
  const edition: FeedEdition = {
    at: new Date().toISOString(),
    title: `Feed ${new Date().toLocaleDateString("es-MX", { timeZone: "America/Mexico_City" })}`,
    body,
  };
  const file = join(HOME, "feed.json");
  const raw = await readFile(file, "utf8").catch(() => '{"editions":[]}');
  const data = JSON.parse(raw);
  data.editions = [edition, ...(data.editions ?? [])].slice(0, 30);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(data, null, 2));
  return edition;
}

export async function listFeed(): Promise<FeedEdition[]> {
  const raw = await readFile(join(HOME, "feed.json"), "utf8").catch(() => '{"editions":[]}');
  return JSON.parse(raw).editions ?? [];
}

// --- Voz (interfaz opcional por API) ---------------------------------------
// TTS/STT compatibles con OpenAI (/audio/speech, /audio/transcriptions).
// Sin AGENT_VOICE_URL/KEY devuelven error de configuración, nunca audio falso.
export async function textToSpeech(
  text: string,
  outPath: string,
  fetchFn: typeof fetch = fetch,
): Promise<string> {
  const url = process.env.AGENT_VOICE_URL;
  const key = process.env.AGENT_VOICE_KEY ?? process.env.AGENT_API_KEY;
  if (!url || !key) throw new Error("Voz sin configurar: falta AGENT_VOICE_URL / AGENT_VOICE_KEY");
  const res = await fetchFn(`${url.replace(/\/$/, "")}/audio/speech`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model: process.env.AGENT_TTS_MODEL ?? "tts-1",
      voice: process.env.AGENT_TTS_VOICE ?? "alloy",
      input: text,
    }),
  });
  if (!res.ok) throw new Error(`TTS ${res.status}`);
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, Buffer.from(await res.arrayBuffer()));
  return outPath;
}

export async function speechToText(
  audioPath: string,
  fetchFn: typeof fetch = fetch,
): Promise<string> {
  const url = process.env.AGENT_VOICE_URL;
  const key = process.env.AGENT_VOICE_KEY ?? process.env.AGENT_API_KEY;
  if (!url || !key) throw new Error("Voz sin configurar: falta AGENT_VOICE_URL / AGENT_VOICE_KEY");
  const form = new FormData();
  form.append("file", new Blob([await readFile(audioPath)]), "audio.ogg");
  form.append("model", process.env.AGENT_STT_MODEL ?? "whisper-1");
  const res = await fetchFn(`${url.replace(/\/$/, "")}/audio/transcriptions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}` },
    body: form,
  });
  if (!res.ok) throw new Error(`STT ${res.status}`);
  const data: any = await res.json();
  return data.text ?? "";
}

export function productNamespace(
  goals: GoalStore = new GoalStore(),
  provider?: { complete: (m: any[], t: any[]) => Promise<{ text: string }> },
): Namespace {
  const str = { type: "string" } as const;
  return {
    name: "product",
    description: "Widgets, metas/seguimiento, feed personal y voz opcional",
    tools: [
      {
        name: "show_widget",
        description: "Muestra un widget en el chat web: card, options o list",
        parameters: {
          type: "object",
          properties: {
            kind: str,
            title: str,
            body: str,
            options: { type: "array", items: str },
            items: { type: "array", items: { type: "object" } },
          },
          required: ["kind", "title"],
        },
        run: async args => {
          const widget = args as Widget;
          return emitWidget(widget)
            ? `Widget ${widget.kind} mostrado: ${widget.title}`
            : `Widget ${widget.kind} (sin interfaz web conectada): ${widget.title}`;
        },
      },
      {
        name: "goal_create",
        description: "Crea una meta de seguimiento",
        parameters: { type: "object", properties: { title: str }, required: ["title"] },
        run: async ({ title }) => {
          const g = await goals.create(title);
          return `Meta creada: ${g.id} — ${g.title}`;
        },
      },
      {
        name: "goal_log",
        description: "Registra avance en una meta",
        parameters: {
          type: "object",
          properties: { id: str, note: str },
          required: ["id", "note"],
        },
        run: async ({ id, note }) => {
          const g = await goals.logProgress(id, note);
          return `Avance registrado en ${g.title} (${g.log.length} entradas)`;
        },
      },
      {
        name: "goal_list",
        description: "Lista metas con estado y último avance",
        parameters: { type: "object", properties: {} },
        run: async () => {
          const list = await goals.list();
          return list.length
            ? list
                .map(
                  g =>
                    `${g.id} [${g.status}] ${g.title}` +
                    (g.log.length ? ` — último: ${g.log[g.log.length - 1].note}` : ""),
                )
                .join("\n")
            : "(sin metas)";
        },
      },
      {
        name: "goal_close",
        description: "Marca una meta como terminada (requiere aprobación)",
        consequential: true,
        parameters: { type: "object", properties: { id: str }, required: ["id"] },
        run: async ({ id }) => `Meta cerrada: ${(await goals.setStatus(id, "done")).title}`,
      },
      {
        name: "feed_generate",
        description: "Genera una edición del feed personal según FEED_PROMPT.md",
        parameters: { type: "object", properties: { context: str } },
        run: async ({ context = "" }) => {
          const edition = await generateFeedEdition(provider, context);
          return `${edition.title}\n${edition.body}`;
        },
      },
      {
        name: "voice_tts",
        description: "Convierte texto a audio por API (opcional, requiere clave configurada)",
        parameters: {
          type: "object",
          properties: { text: str, path: str },
          required: ["text"],
        },
        run: async ({ text, path }) =>
          `Audio guardado en ${await textToSpeech(text, path ?? join(HOME, "voz.mp3"))}`,
      },
      {
        name: "voice_stt",
        description: "Transcribe un audio por API (opcional, requiere clave configurada)",
        parameters: { type: "object", properties: { path: str }, required: ["path"] },
        run: async ({ path }) => speechToText(path),
      },
    ],
  };
}

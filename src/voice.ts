// Voz (ronda F): interfaz STT/TTS por API opcional compatible con OpenAI
// (/audio/speech, /audio/transcriptions). Configuración por entorno:
// AGENT_VOICE_URL + AGENT_VOICE_KEY (o AGENT_API_KEY), AGENT_TTS_MODEL,
// AGENT_STT_MODEL, AGENT_TTS_VOICE. Sin configuración: error claro
// (VoiceNotConfiguredError), nunca audio ni texto fingidos.
//
// La parte de navegador (grabación con MediaRecorder y reproducción)
// vive en public/voice.js, servida por handleVoiceRoutes en /voice.js.
// product.ts ya expone voice_tts/voice_stt como herramientas usando su
// propia implementación; esta es la interfaz completa para la web y
// puede sustituir a aquella cuando se monte (no se tocó product.ts).
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { registerSecretValue, redactSecrets } from "./security/redact.ts";

export class VoiceNotConfiguredError extends Error {
  constructor() {
    super(
      "Voz sin configurar: define AGENT_VOICE_URL y AGENT_VOICE_KEY (o AGENT_API_KEY)",
    );
    this.name = "VoiceNotConfiguredError";
  }
}

export interface VoiceConfig {
  baseUrl?: string;
  apiKey?: string;
  ttsModel: string;
  sttModel: string;
  voice: string;
  fetchFn: typeof fetch;
}

const MAX_TEXT_CHARS = 4_096;
const MAX_AUDIO_BYTES = 25 * 1024 * 1024; // límite típico de Whisper

export class VoiceClient {
  private config: VoiceConfig;
  constructor(config: Partial<VoiceConfig> = {}) {
    this.config = {
      baseUrl: config.baseUrl ?? process.env.AGENT_VOICE_URL,
      apiKey:
        config.apiKey ?? process.env.AGENT_VOICE_KEY ?? process.env.AGENT_API_KEY,
      ttsModel: config.ttsModel ?? process.env.AGENT_TTS_MODEL ?? "tts-1",
      sttModel: config.sttModel ?? process.env.AGENT_STT_MODEL ?? "whisper-1",
      voice: config.voice ?? process.env.AGENT_TTS_VOICE ?? "alloy",
      fetchFn: config.fetchFn ?? fetch,
    };
    registerSecretValue(this.config.apiKey);
  }

  get configured(): boolean {
    return Boolean(this.config.baseUrl && this.config.apiKey);
  }

  status(): { configured: boolean; ttsModel: string; sttModel: string } {
    return {
      configured: this.configured,
      ttsModel: this.config.ttsModel,
      sttModel: this.config.sttModel,
    };
  }

  private requireConfig(): { baseUrl: string; apiKey: string } {
    if (!this.configured) throw new VoiceNotConfiguredError();
    return {
      baseUrl: this.config.baseUrl!.replace(/\/$/, ""),
      apiKey: this.config.apiKey!,
    };
  }

  async textToSpeech(
    text: string,
    opts: { voice?: string; format?: string } = {},
  ): Promise<{ audio: Uint8Array; contentType: string }> {
    const { baseUrl, apiKey } = this.requireConfig();
    if (!text.trim()) throw new Error("Texto vacío para TTS");
    if (text.length > MAX_TEXT_CHARS) {
      throw new Error(`Texto demasiado largo para TTS (máx ${MAX_TEXT_CHARS} caracteres)`);
    }
    const res = await this.config.fetchFn(`${baseUrl}/audio/speech`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: this.config.ttsModel,
        voice: opts.voice ?? this.config.voice,
        input: text,
        ...(opts.format ? { response_format: opts.format } : {}),
      }),
    });
    if (!res.ok) {
      throw new Error(
        `TTS ${res.status}: ${redactSecrets(await res.text()).slice(0, 200)}`,
      );
    }
    return {
      audio: new Uint8Array(await res.arrayBuffer()),
      contentType: res.headers.get("content-type") ?? "audio/mpeg",
    };
  }

  async speechToText(
    audio: Uint8Array,
    opts: { filename?: string; mimeType?: string; language?: string } = {},
  ): Promise<{ text: string }> {
    const { baseUrl, apiKey } = this.requireConfig();
    if (audio.length === 0) throw new Error("Audio vacío para STT");
    if (audio.length > MAX_AUDIO_BYTES) {
      throw new Error("Audio demasiado grande para STT (máx 25 MB)");
    }
    const form = new FormData();
    form.append(
      "file",
      new Blob([audio as BlobPart], { type: opts.mimeType ?? "audio/webm" }),
      opts.filename ?? "audio.webm",
    );
    form.append("model", this.config.sttModel);
    if (opts.language) form.append("language", opts.language);
    const res = await this.config.fetchFn(`${baseUrl}/audio/transcriptions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
    });
    if (!res.ok) {
      throw new Error(
        `STT ${res.status}: ${redactSecrets(await res.text()).slice(0, 200)}`,
      );
    }
    const data: any = await res.json();
    return { text: data.text ?? "" };
  }

  // Conveniencias con archivo (compatibles con lo que product.ts hace).
  async ttsToFile(text: string, outPath: string): Promise<string> {
    const { audio } = await this.textToSpeech(text);
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, audio);
    return outPath;
  }
  async sttFromFile(path: string): Promise<string> {
    const { text } = await this.speechToText(new Uint8Array(await readFile(path)), {
      filename: path.split("/").pop() ?? "audio.webm",
    });
    return text;
  }
}

// --- Rutas listas para montar en server.ts ----------------------------------
// GET  /voice.js          grabación/reproducción en el navegador
// GET  /api/voice/status  { configured, ttsModel, sttModel }
// POST /api/voice/tts     { text, voice? } -> bytes de audio
// POST /api/voice/stt     multipart con campo file, o cuerpo crudo de audio
// Sin configurar, tts/stt responden 503 con el error claro.
export async function handleVoiceRoutes(
  req: Request,
  client: VoiceClient = new VoiceClient(),
): Promise<Response | null> {
  const url = new URL(req.url);

  if (url.pathname === "/voice.js" && req.method === "GET") {
    const data = await readFile(
      join(import.meta.dir, "..", "public", "voice.js"),
    ).catch(() => null);
    if (!data) return new Response("No encontrado", { status: 404 });
    return new Response(data, {
      headers: { "Content-Type": "text/javascript; charset=utf-8" },
    });
  }

  if (url.pathname === "/api/voice/status" && req.method === "GET") {
    return Response.json(client.status());
  }

  if (url.pathname === "/api/voice/tts" && req.method === "POST") {
    try {
      const body: any = await req.json().catch(() => ({}));
      const { audio, contentType } = await client.textToSpeech(
        String(body.text ?? ""),
        { voice: body.voice },
      );
      return new Response(audio as BodyInit, {
        headers: { "Content-Type": contentType },
      });
    } catch (e: any) {
      const status = e instanceof VoiceNotConfiguredError ? 503 : 400;
      return Response.json({ ok: false, error: e.message }, { status });
    }
  }

  if (url.pathname === "/api/voice/stt" && req.method === "POST") {
    try {
      const contentType = req.headers.get("content-type") ?? "";
      let audio: Uint8Array;
      let filename = "audio.webm";
      let mimeType = contentType.split(";")[0] || "audio/webm";
      if (contentType.includes("multipart/form-data")) {
        const form = await req.formData();
        const file = form.get("file");
        if (!(file instanceof Blob)) {
          return Response.json(
            { ok: false, error: "Falta el campo file" },
            { status: 400 },
          );
        }
        audio = new Uint8Array(await file.arrayBuffer());
        filename = (file as File).name || filename;
        mimeType = file.type || mimeType;
      } else {
        audio = new Uint8Array(await req.arrayBuffer());
      }
      const { text } = await client.speechToText(audio, { filename, mimeType });
      return Response.json({ ok: true, text });
    } catch (e: any) {
      const status = e instanceof VoiceNotConfiguredError ? 503 : 400;
      return Response.json({ ok: false, error: e.message }, { status });
    }
  }

  return null;
}

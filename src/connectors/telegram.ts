// Telegram Bot API (ronda B). Token en bóveda (telegram_bot_token) o
// AGENT_TELEGRAM_BOT_TOKEN; base configurable AGENT_TELEGRAM_API_URL
// (defecto https://api.telegram.org) para probar con mock.
// Lecturas libres; enviar mensajes tras aprobación (index.ts).
// Telegram limita con 429 + parameters.retry_after en el cuerpo JSON:
// se respeta esa espera además del Retry-After genérico.
import { resolveSecret, type Vault } from "../security/vault.ts";
import { registerSecretValue } from "../security/redact.ts";
import type { FetchFn } from "../web.ts";
import { rateLimitedFetch, type RateLimitOptions } from "./ratelimit.ts";
import { defaultSleep } from "../robustez.ts";

export class TelegramClient {
  private fetchFn: FetchFn;
  private sleep: (ms: number) => Promise<void>;
  constructor(
    fetchFn: FetchFn = fetch,
    private base = process.env.AGENT_TELEGRAM_API_URL ?? "https://api.telegram.org",
    private vault?: Vault,
    rateOpts: RateLimitOptions = {},
  ) {
    this.fetchFn = rateLimitedFetch(fetchFn, rateOpts);
    this.sleep = rateOpts.sleep ?? defaultSleep;
  }

  private async call(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const token = await resolveSecret("telegram_bot_token", "AGENT_TELEGRAM_BOT_TOKEN", this.vault);
    if (!token) throw new Error("Falta token de Telegram (bóveda telegram_bot_token o AGENT_TELEGRAM_BOT_TOKEN)");
    registerSecretValue(token);
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await this.fetchFn(`${this.base}/bot${token}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(params),
      });
      const data: any = await res.json().catch(() => ({}));
      if (res.status === 429 && data?.parameters?.retry_after && attempt < 2) {
        await this.sleep(Number(data.parameters.retry_after) * 1000);
        continue;
      }
      if (!res.ok || data?.ok === false) {
        throw new Error(`Telegram ${method} ${res.status}: ${data?.description ?? "error"}`);
      }
      return data.result;
    }
    throw new Error(`Telegram ${method}: límite de velocidad persistente (429)`);
  }

  async getMe(): Promise<string> {
    const me = await this.call("getMe");
    return `Bot @${me.username} (${me.first_name}, id ${me.id})`;
  }

  async getUpdates(offset?: number, limit = 20): Promise<string> {
    const updates = await this.call("getUpdates", {
      ...(offset !== undefined ? { offset } : {}),
      limit,
      timeout: 0,
    });
    if (!updates?.length) return "(sin mensajes nuevos)";
    return updates
      .map((u: any) => {
        const m = u.message ?? u.edited_message ?? {};
        return `${u.update_id} | chat ${m.chat?.id ?? "?"} | ${m.from?.first_name ?? ""}: ${m.text ?? "(sin texto)"}`;
      })
      .join("\n");
  }

  async sendMessage(chatId: string | number, text: string): Promise<string> {
    const msg = await this.call("sendMessage", { chat_id: chatId, text });
    return `Mensaje de Telegram enviado a ${chatId} (id ${msg.message_id})`;
  }

  async sendPhoto(chatId: string | number, photoUrl: string, caption?: string): Promise<string> {
    const msg = await this.call("sendPhoto", {
      chat_id: chatId,
      photo: photoUrl,
      ...(caption ? { caption } : {}),
    });
    return `Foto de Telegram enviada a ${chatId} (id ${msg.message_id})`;
  }
}

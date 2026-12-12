// Facebook / Instagram Graph API (ronda B). Token en bóveda (meta_token)
// o AGENT_META_TOKEN; base configurable AGENT_META_API_URL (defecto
// https://graph.facebook.com/v21.0) para probar con mock.
// Lecturas libres; publicar tras aprobación (index.ts). El token va en
// cabecera Authorization, nunca en la URL ni en mensajes de error.
import { resolveSecret, type Vault } from "../security/vault.ts";
import { registerSecretValue } from "../security/redact.ts";
import type { FetchFn } from "../web.ts";
import { rateLimitedFetch, type RateLimitOptions } from "./ratelimit.ts";

export class MetaClient {
  private fetchFn: FetchFn;
  constructor(
    fetchFn: FetchFn = fetch,
    private base = process.env.AGENT_META_API_URL ?? "https://graph.facebook.com/v21.0",
    private vault?: Vault,
    rateOpts: RateLimitOptions = {},
  ) {
    this.fetchFn = rateLimitedFetch(fetchFn, rateOpts);
  }

  private async call(path: string, init: RequestInit = {}): Promise<any> {
    const token = await resolveSecret("meta_token", "AGENT_META_TOKEN", this.vault);
    if (!token) throw new Error("Falta token de Meta (bóveda meta_token o AGENT_META_TOKEN)");
    registerSecretValue(token);
    const res = await this.fetchFn(`${this.base}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(init.headers ?? {}),
      },
    });
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok || data?.error) {
      throw new Error(`Meta Graph ${res.status}: ${data?.error?.message ?? "error"}`);
    }
    return data;
  }

  async pageInfo(pageId: string): Promise<string> {
    const d = await this.call(`/${encodeURIComponent(pageId)}?fields=name,fan_count,followers_count,link`);
    return `${d.name} (id ${d.id}) seguidores=${d.followers_count ?? d.fan_count ?? "?"} ${d.link ?? ""}`;
  }

  async pagePosts(pageId: string, limit = 10): Promise<string> {
    const d = await this.call(
      `/${encodeURIComponent(pageId)}/posts?fields=id,message,created_time,permalink_url&limit=${limit}`,
    );
    const posts = d.data ?? [];
    return posts.length
      ? posts.map((p: any) => `${p.id} | ${p.created_time ?? ""} | ${(p.message ?? "").slice(0, 120)}`).join("\n")
      : "(sin publicaciones)";
  }

  async publishPagePost(pageId: string, message: string, link?: string): Promise<string> {
    const d = await this.call(`/${encodeURIComponent(pageId)}/feed`, {
      method: "POST",
      body: JSON.stringify({ message, ...(link ? { link } : {}) }),
    });
    return `Publicado en la Página ${pageId}: post ${d.id}`;
  }

  async igProfile(igUserId: string): Promise<string> {
    const d = await this.call(
      `/${encodeURIComponent(igUserId)}?fields=username,followers_count,media_count`,
    );
    return `@${d.username} seguidores=${d.followers_count ?? "?"} publicaciones=${d.media_count ?? "?"}`;
  }

  async igMedia(igUserId: string, limit = 10): Promise<string> {
    const d = await this.call(
      `/${encodeURIComponent(igUserId)}/media?fields=id,caption,timestamp,permalink&limit=${limit}`,
    );
    const media = d.data ?? [];
    return media.length
      ? media.map((m: any) => `${m.id} | ${m.timestamp ?? ""} | ${(m.caption ?? "").slice(0, 120)}`).join("\n")
      : "(sin publicaciones)";
  }

  // Instagram exige dos pasos: crear contenedor y publicarlo.
  async publishIgPhoto(igUserId: string, imageUrl: string, caption?: string): Promise<string> {
    const container = await this.call(`/${encodeURIComponent(igUserId)}/media`, {
      method: "POST",
      body: JSON.stringify({ image_url: imageUrl, ...(caption ? { caption } : {}) }),
    });
    const published = await this.call(`/${encodeURIComponent(igUserId)}/media_publish`, {
      method: "POST",
      body: JSON.stringify({ creation_id: container.id }),
    });
    return `Publicado en Instagram ${igUserId}: media ${published.id}`;
  }
}

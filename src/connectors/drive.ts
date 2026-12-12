// Google Drive + Docs por API REST (ronda B). Mismo patrón que Gmail:
// token OAuth de la bóveda/entorno o proveedor OAuth con refresco
// (oauth.ts), lecturas libres y escrituras tras aprobación en index.ts.
// Bases configurables por entorno para probar con mock:
//   AGENT_DRIVE_API_URL    defecto https://www.googleapis.com/drive/v3
//   AGENT_DRIVE_UPLOAD_URL defecto https://www.googleapis.com/upload/drive/v3
//   AGENT_DOCS_API_URL     defecto https://docs.googleapis.com/v1
//   token: bóveda drive_token / AGENT_DRIVE_TOKEN / OAuth Google
import { resolveSecret, type Vault } from "../security/vault.ts";
import { registerSecretValue } from "../security/redact.ts";
import type { FetchFn } from "../web.ts";
import { rateLimitedFetch } from "./ratelimit.ts";

export type TokenProvider = () => Promise<string | undefined>;

export class GoogleDriveClient {
  private fetchFn: FetchFn;
  constructor(
    fetchFn: FetchFn = fetch,
    private base = process.env.AGENT_DRIVE_API_URL ?? "https://www.googleapis.com/drive/v3",
    private vault?: Vault,
    private opts: { tokenProvider?: TokenProvider; uploadBase?: string; docsBase?: string } = {},
  ) {
    this.fetchFn = rateLimitedFetch(fetchFn);
  }
  private get uploadBase() {
    return this.opts.uploadBase ?? process.env.AGENT_DRIVE_UPLOAD_URL ?? "https://www.googleapis.com/upload/drive/v3";
  }
  private get docsBase() {
    return this.opts.docsBase ?? process.env.AGENT_DOCS_API_URL ?? "https://docs.googleapis.com/v1";
  }

  private async token(): Promise<string> {
    const fromOAuth = await this.opts.tokenProvider?.().catch(() => undefined);
    const token = fromOAuth ?? (await resolveSecret("drive_token", "AGENT_DRIVE_TOKEN", this.vault));
    if (!token) {
      throw new Error("Falta token de Google Drive (OAuth, bóveda drive_token o AGENT_DRIVE_TOKEN)");
    }
    registerSecretValue(token);
    return token;
  }

  private async call(url: string, init: RequestInit = {}, raw = false): Promise<any> {
    const res = await this.fetchFn(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${await this.token()}`,
        "Content-Type": "application/json",
        ...(init.headers ?? {}),
      },
    });
    if (!res.ok) throw new Error(`Drive/Docs API ${res.status}: ${(await res.text()).slice(0, 300)}`);
    if (res.status === 204) return {};
    return raw ? res.text() : res.json();
  }

  async listFiles(query = "", limit = 20): Promise<string> {
    const q = query ? `&q=${encodeURIComponent(query)}` : "";
    const data = await this.call(
      `${this.base}/files?pageSize=${limit}&fields=files(id,name,mimeType,modifiedTime,size)${q}`,
    );
    const files = data.files ?? [];
    return files.length
      ? files.map((f: any) => `${f.id} | ${f.name} (${f.mimeType}) ${f.modifiedTime ?? ""}`).join("\n")
      : "(sin archivos)";
  }

  async fileMeta(id: string): Promise<any> {
    return this.call(`${this.base}/files/${encodeURIComponent(id)}?fields=id,name,mimeType,modifiedTime,size`);
  }

  // Lee texto: Google Docs/Sheets se exportan a text/plain; el resto alt=media.
  async readFile(id: string): Promise<string> {
    const meta = await this.fileMeta(id);
    if (String(meta.mimeType ?? "").startsWith("application/vnd.google-apps.")) {
      return this.call(
        `${this.base}/files/${encodeURIComponent(id)}/export?mimeType=text%2Fplain`,
        {},
        true,
      );
    }
    return this.call(`${this.base}/files/${encodeURIComponent(id)}?alt=media`, {}, true);
  }

  // Sube un archivo de texto (multipart upload). Escritura: aprobación.
  async createFile(name: string, content: string, mimeType = "text/plain", folderId?: string): Promise<string> {
    const boundary = `agente_drive_${Math.random().toString(36).slice(2)}`;
    const metadata = JSON.stringify({ name, mimeType, ...(folderId ? { parents: [folderId] } : {}) });
    const body =
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
      `--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n${content}\r\n--${boundary}--\r\n`;
    const data = await this.call(`${this.uploadBase}/files?uploadType=multipart`, {
      method: "POST",
      headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
      body,
    });
    return `Archivo creado en Drive: ${data.id} (${name})`;
  }

  async deleteFile(id: string): Promise<string> {
    await this.call(`${this.base}/files/${encodeURIComponent(id)}`, { method: "DELETE" });
    return `Archivo ${id} enviado a la papelera/borrado de Drive`;
  }

  // --- Google Docs ---
  async readDoc(id: string): Promise<string> {
    const data = await this.call(`${this.docsBase}/documents/${encodeURIComponent(id)}`);
    const lines: string[] = [];
    for (const el of data.body?.content ?? []) {
      const runs = el.paragraph?.elements ?? [];
      const text = runs.map((r: any) => r.textRun?.content ?? "").join("");
      if (text.trim()) lines.push(text.replace(/\n$/, ""));
    }
    return `${data.title ?? "(sin título)"}\n\n${lines.join("\n")}`;
  }

  async createDoc(title: string, text = ""): Promise<string> {
    const data = await this.call(`${this.docsBase}/documents`, {
      method: "POST",
      body: JSON.stringify({ title }),
    });
    if (text && data.documentId) {
      await this.call(`${this.docsBase}/documents/${encodeURIComponent(data.documentId)}:batchUpdate`, {
        method: "POST",
        body: JSON.stringify({
          requests: [{ insertText: { location: { index: 1 }, text } }],
        }),
      });
    }
    return `Documento creado: ${data.documentId} (${title})`;
  }
}

// Gmail y Google Calendar por API REST con token OAuth (capa 1).
// El token vive en la bóveda (gmail_token / gcal_token) o en entorno;
// jamás se devuelve al modelo. Bases configurables para pruebas con mock.
import { resolveSecret, type Vault } from "../security/vault.ts";
import { registerSecretValue } from "../security/redact.ts";
import type { FetchFn } from "../web.ts";

async function googleFetch(
  base: string,
  path: string,
  token: string | undefined,
  fetchFn: FetchFn,
  init: RequestInit = {},
): Promise<any> {
  if (!token) throw new Error("Falta token OAuth de Google (bóveda o variable de entorno)");
  registerSecretValue(token);
  const res = await fetchFn(`${base}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  if (!res.ok) throw new Error(`Google API ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res.status === 204 ? {} : res.json();
}

export class GmailClient {
  constructor(
    private fetchFn: FetchFn = fetch,
    private base = process.env.AGENT_GMAIL_API_URL ?? "https://gmail.googleapis.com/gmail/v1",
    private vault?: Vault,
  ) {}
  private token() {
    return resolveSecret("gmail_token", "AGENT_GMAIL_TOKEN", this.vault);
  }
  async list(query = "", limit = 10): Promise<string> {
    const data = await googleFetch(
      this.base,
      `/users/me/messages?maxResults=${limit}${query ? `&q=${encodeURIComponent(query)}` : ""}`,
      await this.token(),
      this.fetchFn,
    );
    const ids: string[] = (data.messages ?? []).map((m: any) => m.id);
    if (!ids.length) return "(sin mensajes)";
    const lines: string[] = [];
    for (const id of ids) {
      const msg = await googleFetch(
        this.base,
        `/users/me/messages/${id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date`,
        await this.token(),
        this.fetchFn,
      );
      const headers = Object.fromEntries(
        (msg.payload?.headers ?? []).map((h: any) => [h.name, h.value]),
      );
      lines.push(`${id} | ${headers.Date ?? ""} | ${headers.From ?? ""} | ${headers.Subject ?? "(sin asunto)"}`);
    }
    return lines.join("\n");
  }
  async read(id: string): Promise<string> {
    const msg = await googleFetch(
      this.base,
      `/users/me/messages/${id}?format=full`,
      await this.token(),
      this.fetchFn,
    );
    const decode = (data?: string) =>
      data ? Buffer.from(data.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8") : "";
    const walk = (part: any): string => {
      if (!part) return "";
      if (part.mimeType === "text/plain" && part.body?.data) return decode(part.body.data);
      return (part.parts ?? []).map(walk).filter(Boolean).join("\n");
    };
    const headers = Object.fromEntries(
      (msg.payload?.headers ?? []).map((h: any) => [h.name, h.value]),
    );
    return `De: ${headers.From ?? ""}\nAsunto: ${headers.Subject ?? ""}\nFecha: ${headers.Date ?? ""}\n\n${walk(msg.payload) || msg.snippet || ""}`;
  }
  async send(to: string, subject: string, body: string): Promise<string> {
    const raw = Buffer.from(
      `To: ${to}\r\nSubject: ${subject}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}`,
    )
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_");
    const data = await googleFetch(this.base, "/users/me/messages/send", await this.token(), this.fetchFn, {
      method: "POST",
      body: JSON.stringify({ raw }),
    });
    return `Correo enviado vía Gmail (id ${data.id}) a ${to}`;
  }
}

export class GoogleCalendarClient {
  constructor(
    private fetchFn: FetchFn = fetch,
    private base = process.env.AGENT_GCAL_API_URL ?? "https://www.googleapis.com/calendar/v3",
    private vault?: Vault,
  ) {}
  private token() {
    return resolveSecret("gcal_token", "AGENT_GCAL_TOKEN", this.vault);
  }
  async listEvents(calendarId = "primary", limit = 10): Promise<string> {
    const now = new Date().toISOString();
    const data = await googleFetch(
      this.base,
      `/calendars/${encodeURIComponent(calendarId)}/events?timeMin=${encodeURIComponent(now)}&maxResults=${limit}&singleEvents=true&orderBy=startTime`,
      await this.token(),
      this.fetchFn,
    );
    const items = data.items ?? [];
    if (!items.length) return "(sin eventos próximos)";
    return items
      .map(
        (e: any) =>
          `${e.id} | ${e.start?.dateTime ?? e.start?.date ?? ""} → ${e.end?.dateTime ?? e.end?.date ?? ""} | ${e.summary ?? "(sin título)"}${e.location ? ` @ ${e.location}` : ""}`,
      )
      .join("\n");
  }
  async createEvent(
    calendarId: string,
    event: { summary: string; start: string; end: string; description?: string; location?: string },
  ): Promise<string> {
    const data = await googleFetch(
      this.base,
      `/calendars/${encodeURIComponent(calendarId)}/events`,
      await this.token(),
      this.fetchFn,
      {
        method: "POST",
        body: JSON.stringify({
          summary: event.summary,
          description: event.description,
          location: event.location,
          start: { dateTime: event.start, timeZone: "America/Mexico_City" },
          end: { dateTime: event.end, timeZone: "America/Mexico_City" },
        }),
      },
    );
    return `Evento creado: ${data.id} (${event.summary})`;
  }
}

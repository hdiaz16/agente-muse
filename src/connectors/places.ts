// Mapas / lugares (ronda B): búsqueda de negocios y detalle, estilo
// Google Places (legacy textsearch/details). Base y clave configurables:
//   AGENT_PLACES_API_URL  defecto https://maps.googleapis.com/maps/api/place
//   clave: bóveda places_api_key o AGENT_PLACES_API_KEY
// Solo lecturas. La clave va como parámetro `key` (así lo pide Places);
// nunca se incluye en mensajes de error.
import { resolveSecret, type Vault } from "../security/vault.ts";
import { registerSecretValue } from "../security/redact.ts";
import type { FetchFn } from "../web.ts";
import { rateLimitedFetch, type RateLimitOptions } from "./ratelimit.ts";

export class PlacesClient {
  private fetchFn: FetchFn;
  constructor(
    fetchFn: FetchFn = fetch,
    private base = process.env.AGENT_PLACES_API_URL ?? "https://maps.googleapis.com/maps/api/place",
    private vault?: Vault,
    rateOpts: RateLimitOptions = {},
  ) {
    this.fetchFn = rateLimitedFetch(fetchFn, rateOpts);
  }

  private async call(path: string, params: Record<string, string>): Promise<any> {
    const key = await resolveSecret("places_api_key", "AGENT_PLACES_API_KEY", this.vault);
    if (!key) throw new Error("Falta clave de lugares (bóveda places_api_key o AGENT_PLACES_API_KEY)");
    registerSecretValue(key);
    const qs = new URLSearchParams({ ...params, key });
    const res = await this.fetchFn(`${this.base}${path}?${qs}`);
    if (!res.ok) throw new Error(`Places ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const data: any = await res.json();
    if (data.status && data.status !== "OK" && data.status !== "ZERO_RESULTS") {
      throw new Error(`Places: ${data.status}${data.error_message ? ` — ${data.error_message}` : ""}`);
    }
    return data;
  }

  async searchText(query: string, limit = 10): Promise<string> {
    const data = await this.call("/textsearch/json", { query, language: "es" });
    const results = (data.results ?? []).slice(0, limit);
    return results.length
      ? results
          .map(
            (r: any) =>
              `${r.place_id} | ${r.name} — ${r.formatted_address ?? ""}${r.rating ? ` ★${r.rating} (${r.user_ratings_total ?? 0})` : ""}`,
          )
          .join("\n")
      : "(sin resultados)";
  }

  async details(placeId: string): Promise<string> {
    const data = await this.call("/details/json", {
      place_id: placeId,
      fields: "name,formatted_address,formatted_phone_number,website,rating,opening_hours,url",
      language: "es",
    });
    const r = data.result ?? {};
    const hours = r.opening_hours?.weekday_text?.join("; ") ?? "";
    return [
      `${r.name ?? placeId}`,
      r.formatted_address ?? "",
      r.formatted_phone_number ? `Tel: ${r.formatted_phone_number}` : "",
      r.website ? `Web: ${r.website}` : "Web: (sin sitio)",
      r.rating ? `★${r.rating}` : "",
      hours ? `Horario: ${hours}` : "",
      r.url ?? "",
    ]
      .filter(Boolean)
      .join("\n");
  }
}

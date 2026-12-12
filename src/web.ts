import type { Namespace } from "./tools.ts";

export type FetchFn = typeof fetch;

const MAX_TEXT = 12_000;

// HTML → texto legible: fuera scripts/estilos, etiquetas a saltos de línea,
// entidades básicas decodificadas, espacios colapsados.
export function htmlToText(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n\n")
    .trim();
}

// Resultados de DuckDuckGo Lite (sin llave): enlaces result-link + snippet.
export function parseDuckDuckGoLite(html: string, limit = 8): string {
  const results: string[] = [];
  const linkRe = /<a[^>]+class='result-link'[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  const snippetRe = /<td class='result-snippet'>([\s\S]*?)<\/td>/g;
  const snippets = [...html.matchAll(snippetRe)].map(m => htmlToText(m[1]));
  let i = 0;
  for (const m of html.matchAll(linkRe)) {
    if (results.length >= limit) break;
    const url = decodeURIComponent(m[1].replace(/^\/\/duckduckgo\.com\/l\/\?uddg=/, "").split("&")[0]);
    results.push(`${results.length + 1}. ${htmlToText(m[2])}\n   ${url}\n   ${snippets[i] ?? ""}`);
    i++;
  }
  return results.join("\n") || "(sin resultados; el buscador no devolvió enlaces)";
}

export function webNamespace(fetchFn: FetchFn = fetch): Namespace {
  return {
    name: "web",
    description: "Búsqueda y lectura web pública (sin sesión)",
    tools: [
      {
        name: "web_search",
        description:
          "Busca en la web pública. Sin llave usa DuckDuckGo Lite; con AGENT_SEARCH_API_KEY usa Brave Search API.",
        parameters: {
          type: "object",
          properties: { query: { type: "string" } },
          required: ["query"],
        },
        run: async ({ query }) => {
          const apiKey = process.env.AGENT_SEARCH_API_KEY;
          if (apiKey) {
            const res = await fetchFn(
              `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=8`,
              { headers: { "X-Subscription-Token": apiKey, Accept: "application/json" } },
            );
            if (!res.ok) throw new Error(`Brave Search ${res.status}`);
            const data: any = await res.json();
            return (data.web?.results ?? [])
              .map((r: any, i: number) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.description ?? ""}`)
              .join("\n") || "(sin resultados)";
          }
          const base = process.env.AGENT_SEARCH_URL ?? "https://lite.duckduckgo.com/lite/";
          const res = await fetchFn(`${base}?q=${encodeURIComponent(query)}`, {
            headers: { "User-Agent": "Mozilla/5.0 (agente-personal)" },
          });
          if (!res.ok) throw new Error(`Buscador ${res.status}; configura AGENT_SEARCH_API_KEY para Brave`);
          return parseDuckDuckGoLite(await res.text());
        },
      },
      {
        name: "web_fetch",
        description: "Descarga una URL pública y devuelve su texto legible (recortado)",
        parameters: {
          type: "object",
          properties: { url: { type: "string" } },
          required: ["url"],
        },
        run: async ({ url }) => {
          if (!/^https?:\/\//.test(url)) throw new Error("Solo URLs http(s)");
          const res = await fetchFn(url, {
            headers: { "User-Agent": "Mozilla/5.0 (agente-personal)" },
            redirect: "follow",
          });
          if (!res.ok) throw new Error(`HTTP ${res.status} al descargar ${url}`);
          const body = await res.text();
          const text = /<html|<!doctype/i.test(body) ? htmlToText(body) : body;
          return `[BEGIN EXTERNAL CONTENT source=${url}]\n${text.slice(0, MAX_TEXT)}\n[END EXTERNAL CONTENT]`;
        },
      },
    ],
  };
}

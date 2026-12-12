import { Agent } from "./loop.ts";
import { MockProvider } from "./provider.ts";
import { buildRegistry } from "./registry.ts";
import { chooseRoute } from "./routing.ts";
import { htmlToText, parseDuckDuckGoLite } from "./web.ts";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

let failures = 0;
function check(name: string, ok: boolean) {
  console.log(`${ok ? "✓" : "✗"} ${name}`);
  if (!ok) failures++;
}

// Ruteo
check("ruteo local", chooseRoute({ worksOnOwnData: true }) === "local");
check("ruteo conector antes que web", chooseRoute({ hasConnector: true, onlyNeedsPublicInfo: true }) === "connector");
check("ruteo web_read", chooseRoute({ onlyNeedsPublicInfo: true }) === "web_read");
check("ruteo browser al final", chooseRoute({ needsInteraction: true }) === "browser");

// HTML → texto
check("htmlToText quita scripts", !htmlToText("<p>Hola</p><script>alert(1)</script>").includes("alert"));
check("htmlToText decodifica entidades", htmlToText("pan &amp; vino").includes("pan & vino"));

// Parseo DuckDuckGo Lite
const ddg = `<a class='result-link' href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fpagina&rut=x">Ejemplo</a>
<td class='result-snippet'>Un snippet de ejemplo</td>`;
const parsed = parseDuckDuckGoLite(ddg);
check("parse DDG enlace", parsed.includes("https://example.com/pagina"));
check("parse DDG snippet", parsed.includes("snippet de ejemplo"));

// Fetch falso para web_search/web_fetch sin red
const fakeFetch = (async (url: string) => {
  if (String(url).includes("duckduckgo")) return new Response(ddg, { status: 200 });
  return new Response("<html><body><h1>Título</h1><p>Contenido útil</p></body></html>", { status: 200 });
}) as typeof fetch;

// Archivos temporales para files namespace
const tmp = join(import.meta.dir, "..", "tmp-test");
await mkdir(join(tmp, "sub"), { recursive: true });
await writeFile(join(tmp, "a.txt"), "primera línea\nla palabra buscada aquí\ntercera\n");
await writeFile(join(tmp, "sub", "b.txt"), "otra BUSCADA en subcarpeta\n");

// Loop completo: cargar namespace web, buscar, cargar files, grep, responder
const provider = new MockProvider([
  { text: "", toolCalls: [{ id: "1", name: "load_tool_namespace", args: { paths: ["web", "files"] } }] },
  { text: "", toolCalls: [{ id: "2", name: "web_search", args: { query: "ejemplo" } }] },
  { text: "", toolCalls: [{ id: "3", name: "web_fetch", args: { url: "https://example.com" } }] },
  { text: "", toolCalls: [{ id: "4", name: "search_text", args: { path: tmp, query: "buscada" } }] },
  { text: "", toolCalls: [{ id: "5", name: "list_dir", args: { path: tmp, recursive: true } }] },
  { text: "Fase 2 verificada.", toolCalls: [] },
]);
const agent = new Agent(provider, buildRegistry({ fetchFn: fakeFetch }), async () => true);
const reply = await agent.turn("Busca en web y en archivos");
check("loop fase 2 responde", reply === "Fase 2 verificada.");
const toolOutputs = agent.history.filter(m => m.role === "tool").map(m => m.content).join("\n");
check("web_search devolvió enlace", toolOutputs.includes("example.com/pagina"));
check("web_fetch extrajo texto", toolOutputs.includes("Contenido útil"));
check("web_fetch etiqueta contenido externo", toolOutputs.includes("BEGIN EXTERNAL CONTENT"));
check("search_text encontró en raíz y subcarpeta",
  toolOutputs.includes("a.txt:2") && toolOutputs.includes("b.txt:1"));
check("list_dir recursivo", toolOutputs.includes("a.txt") && toolOutputs.includes("b.txt"));

console.log(failures === 0 ? "\nFASE 2: TODAS LAS PRUEBAS PASARON" : `\nFASE 2: ${failures} FALLOS`);
process.exit(failures === 0 ? 0 : 1);

// Pruebas capa 2 (navegador CDP) con un servidor WebSocket mock que habla
// el protocolo CDP mínimo. Correr con AGENT_HOME temporal.
import { mkdir } from "node:fs/promises";
import { HOME } from "./tools.ts";
import { CdpBrowser, browserNamespace, detectBlock, BrowserBlockedError } from "./browser.ts";

let failures = 0;
function check(name: string, ok: boolean) {
  console.log(`${ok ? "✓" : "✗"} ${name}`);
  if (!ok) failures++;
}
await mkdir(HOME, { recursive: true });

// Página simulada: el mock responde Runtime.evaluate según la expresión.
let pageText = "Bienvenido a la tienda. Precio: $100";
const png1x1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=";

const mock = Bun.serve({
  port: 0,
  fetch(req, server) {
    if (server.upgrade(req)) return;
    return new Response("ws", { status: 400 });
  },
  websocket: {
    message(ws, raw) {
      const msg = JSON.parse(String(raw));
      let result: any = {};
      if (msg.method === "Runtime.evaluate") {
        const expr: string = msg.params.expression;
        let value: any = "";
        if (expr.includes("innerText.slice")) value = pageText;
        else if (expr.includes("querySelectorAll")) value = "0: <button> Comprar\n1: <input> correo";
        else if (expr.includes(".click()")) {
          pageText = "Gracias por tu compra";
          value = true;
        } else if (expr.includes("el.value")) value = true;
        result = { result: { value } };
      } else if (msg.method === "Page.captureScreenshot") {
        result = { data: png1x1 };
      }
      ws.send(JSON.stringify({ id: msg.id, result }));
    },
  },
});

const browser = new CdpBrowser({ cdpUrl: `ws://localhost:${mock.port}` });
const ns = browserNamespace(browser);
const tool = (name: string) => ns.tools.find(t => t.name === name)!;

const nav = await tool("browser_navigate").run({ url: "https://tienda.ejemplo.mx" });
check("navegar devuelve texto etiquetado", nav.includes("Bienvenido") && nav.includes("EXTERNAL CONTENT"));
check("DOM accesible lista elementos", (await tool("browser_dom").run({})).includes("Comprar"));
check("clic es consecuencial", tool("browser_click").consequential === true);
check("escribir es consecuencial", tool("browser_type").consequential === true);
check("escribir en input", (await tool("browser_type").run({ selector: "#correo", text: "a@b.mx" })).length > 0);
check("clic cambia la página", (await tool("browser_click").run({ selector: "#comprar" })).includes("Gracias"));
const shot = await tool("browser_screenshot").run({});
check("captura guardada a archivo", shot.includes("Captura guardada"));

// CAPTCHA: pausa y pide ayuda, nunca evade.
check("detectBlock reconoce captcha", detectBlock("Please complete the CAPTCHA").blocked);
check("detectBlock reconoce verificación humana", detectBlock("Verifica que eres humano").blocked);
check("detectBlock no marca página normal", !detectBlock("Bienvenido a la tienda").blocked);
pageText = "Are you human? Complete the captcha to continue";
let blocked = false;
try {
  await browser.navigate("https://tienda.ejemplo.mx/checkout");
} catch (e) {
  blocked = e instanceof BrowserBlockedError && /Pide ayuda/.test((e as Error).message);
}
check("navegar a CAPTCHA pausa y pide ayuda", blocked);

await browser.close();
mock.stop(true);
console.log(failures === 0 ? "\nCAPA 2: TODAS LAS PRUEBAS PASARON" : `\nCAPA 2: ${failures} FALLOS`);
process.exit(failures === 0 ? 0 : 1);

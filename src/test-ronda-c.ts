// Pruebas ronda C (navegador real): pestañas, iframes, espera de
// selector/red, descargas, subida de archivos y pausa/reanudación.
// Mock CDP extendido que simula Target.*, Page.getFrameTree,
// createIsolatedWorld, Network.*, Browser.setDownloadBehavior y DOM.*.
// Chrome real: en esta VM el único binario (/opt/meta-chromium/chrome)
// no arranca headless por política WebGL de Hatch, así que no se prueba
// contra Chrome real aquí (límite honesto; ver reporte). Si hay un Chrome
// usable, AGENT_CHROME_PATH lo lanza vía CdpBrowser sin cambiar el código.
// Correr con AGENT_HOME temporal.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { HOME } from "./tools.ts";
import { CdpBrowser, browserNamespace } from "./browser.ts";

let failures = 0;
let total = 0;
function check(name: string, ok: boolean) {
  total++;
  console.log(`${ok ? "✓" : "✗"} ${name}`);
  if (!ok) failures++;
}
await mkdir(HOME, { recursive: true });

// --- Mock CDP extendido -----------------------------------------------------
interface MockTab {
  targetId: string;
  url: string;
  title: string;
}
const tabs = new Map<string, MockTab>([
  ["tab-1", { targetId: "tab-1", url: "https://tienda.ejemplo.mx", title: "Tienda" }],
]);
const sessions = new Map<string, string>(); // sessionId -> targetId
let tabSeq = 1;
let downloadDir = "";
let uploadedFiles: string[] = [];
let selectorPolls = 0;
const sockets = new Set<any>();
const pageTextByTab: Record<string, string> = {
  "tab-1": "Bienvenido a la tienda",
};

function sendEvent(method: string, params: any, sessionId?: string) {
  const raw = JSON.stringify({ method, params, ...(sessionId ? { sessionId } : {}) });
  for (const ws of sockets) ws.send(raw);
}

const mock = Bun.serve({
  port: 0,
  fetch(req, server) {
    if (server.upgrade(req)) return;
    return new Response("ws", { status: 400 });
  },
  websocket: {
    open(ws) {
      sockets.add(ws);
    },
    close(ws) {
      sockets.delete(ws);
    },
    message(ws, raw) {
      const msg = JSON.parse(String(raw));
      const tabId = (msg.sessionId && sessions.get(msg.sessionId)) || "tab-1";
      let result: any = {};
      switch (msg.method) {
        case "Target.getTargets":
          result = {
            targetInfos: [...tabs.values()].map(t => ({ ...t, type: "page" })),
          };
          break;
        case "Target.createTarget": {
          const targetId = `tab-${++tabSeq}`;
          tabs.set(targetId, { targetId, url: msg.params.url, title: "" });
          pageTextByTab[targetId] = `Página de ${msg.params.url}`;
          result = { targetId };
          break;
        }
        case "Target.attachToTarget": {
          const sessionId = `sesion-${msg.params.targetId}`;
          sessions.set(sessionId, msg.params.targetId);
          result = { sessionId };
          break;
        }
        case "Target.closeTarget":
          tabs.delete(msg.params.targetId);
          break;
        case "Page.navigate": {
          const tab = tabs.get(tabId);
          if (tab) tab.url = msg.params.url;
          pageTextByTab[tabId] = `Contenido de ${msg.params.url}`;
          // Red simulada: una petición que tarda 300 ms en terminar.
          sendEvent("Network.requestWillBeSent", { requestId: "req-1", type: "Document" }, msg.sessionId);
          setTimeout(
            () => sendEvent("Network.loadingFinished", { requestId: "req-1" }, msg.sessionId),
            300,
          );
          break;
        }
        case "Page.getFrameTree":
          result = {
            frameTree: {
              frame: { id: "frame-main", url: tabs.get(tabId)?.url ?? "", name: "" },
              childFrames: [
                {
                  frame: { id: "frame-pago", url: "https://pagos.ejemplo.mx/widget", name: "pago" },
                  childFrames: [],
                },
              ],
            },
          };
          break;
        case "Page.createIsolatedWorld":
          result = {
            executionContextId: msg.params.frameId === "frame-pago" ? 99 : 1,
          };
          break;
        case "Browser.setDownloadBehavior":
          downloadDir = msg.params.downloadPath;
          break;
        case "DOM.getDocument":
          result = { root: { nodeId: 1 } };
          break;
        case "DOM.querySelector":
          result = { nodeId: msg.params.selector === "#archivo" ? 7 : 0 };
          break;
        case "DOM.setFileInputFiles":
          uploadedFiles = msg.params.files;
          break;
        case "Runtime.evaluate": {
          const expr: string = msg.params.expression;
          let value: any = "";
          if (msg.params.contextId === 99) value = "Widget de pago: total $100";
          else if (expr === "location.href") value = tabs.get(tabId)?.url ?? "";
          else if (expr.includes("innerText.slice")) value = pageTextByTab[tabId] ?? "";
          else if (expr.includes('querySelector("#tardio")') || expr.includes("querySelector(\"#tardio\")")) {
            // El elemento "aparece" a la tercera consulta (sitio JS).
            value = ++selectorPolls >= 3;
          } else if (expr.includes(".click()")) {
            value = true;
            if (expr.includes("#descargar") && downloadDir) {
              // Descarga simulada: .crdownload y luego archivo completo.
              void (async () => {
                await mkdir(downloadDir, { recursive: true });
                await writeFile(join(downloadDir, "factura.pdf.crdownload"), "parcial");
                sendEvent("Browser.downloadWillBegin", {
                  guid: "guid-1",
                  suggestedFilename: "factura.pdf",
                });
                setTimeout(async () => {
                  await writeFile(join(downloadDir, "factura.pdf"), "%PDF-factura-completa");
                  sendEvent("Browser.downloadProgress", { guid: "guid-1", state: "completed" });
                }, 250);
              })();
            }
          } else if (expr.includes("querySelector")) value = false;
          result = { result: { value } };
          break;
        }
      }
      ws.send(JSON.stringify({ id: msg.id, result, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}) }));
    },
  },
});

const browser = new CdpBrowser({ cdpUrl: `ws://localhost:${mock.port}` });
const ns = browserNamespace(browser);
const tool = (name: string) => ns.tools.find(t => t.name === name)!;

// Pestañas: listar, crear, operar en la activa, cambiar, cerrar.
const initial = await browser.listTabs();
check("listTabs lista la pestaña inicial", initial.length === 1 && initial[0].targetId === "tab-1");
await browser.switchTab("tab-1");
check("switchTab deja activa la pestaña", browser.activeTargetId === "tab-1");
const navText = await browser.navigate("https://tienda.ejemplo.mx/catalogo");
check("navegar en pestaña activa", navText.includes("catalogo"));

// Espera de red: la navegación disparó una petición de 300 ms.
const idleStart = Date.now();
const idle = await browser.waitForNetworkIdle({ idleMs: 200, timeoutMs: 5_000 });
check("waitForNetworkIdle espera a que termine la petición", idle.inflight === 0 && Date.now() - idleStart >= 150);

const second = await browser.createTab("https://ejemplo.mx/otra");
check("createTab crea y activa", second.active && browser.activeTargetId === second.targetId);
check("listTabs ahora trae dos", (await browser.listTabs()).length === 2);
check("operar en la nueva pestaña lee su texto", (await browser.readText()).includes("otra"));
await browser.switchTab("tab-1");
check("volver a la primera pestaña", browser.currentUrl.includes("catalogo"));
await browser.closeTab(second.targetId);
check("closeTab cierra y queda una", (await browser.listTabs()).length === 1);

// Iframes.
const frames = await browser.listFrames();
check("listFrames trae principal + iframe", frames.length === 2 && frames[1].id === "frame-pago" && frames[1].parentId === "frame-main");
check("leer texto dentro del iframe", (await browser.readTextInFrame("frame-pago")).includes("Widget de pago"));
check("evaluateInFrame ejecuta en el frame", String(await browser.evaluateInFrame("frame-pago", "document.title")).includes("Widget"));

// Espera de selector (aparece a la tercera consulta).
selectorPolls = 0;
check("waitForSelector espera a que aparezca", (await browser.waitForSelector("#tardio", { timeoutMs: 3_000, intervalMs: 50 })) === true);
let selectorTimeout = false;
try {
  await browser.waitForSelector("#nunca", { timeoutMs: 300, intervalMs: 50 });
} catch (e: any) {
  selectorTimeout = /Timeout.*#nunca/.test(e.message);
}
check("waitForSelector agota con error claro", selectorTimeout);

// Descarga: clic que descarga y espera del archivo completo.
const download = await browser.downloadVia(() => browser.click("#descargar"), 5_000);
check("descarga llega completa a la carpeta", download.filename === "factura.pdf" && existsSync(download.path));
check("contenido descargado íntegro", (await readFile(download.path, "utf8")).includes("factura-completa"));
check("guid de descarga capturado del evento", download.guid === "guid-1");

// Subida de archivos.
const toUpload = join(HOME, "subir.txt");
await writeFile(toUpload, "datos a subir");
const uploadMsg = await browser.uploadFiles("#archivo", [toUpload]);
check("uploadFiles usa DOM.setFileInputFiles", uploadedFiles[0] === toUpload && uploadMsg.includes("subir.txt"));
let uploadMissing = false;
try {
  await browser.uploadFiles("#archivo", [join(HOME, "no-existe.txt")]);
} catch (e: any) {
  uploadMissing = /no existe/.test(e.message);
}
check("uploadFiles rechaza archivo inexistente", uploadMissing);
let uploadNoInput = false;
try {
  await browser.uploadFiles("#otro", [toUpload]);
} catch (e: any) {
  uploadNoInput = /Sin input/.test(e.message);
}
check("uploadFiles rechaza selector sin input", uploadNoInput);

// Toma de control: pausa con estado en disco y reanudación.
const state = await browser.pauseForUser({
  task: "comprar en la tienda",
  step: "resolver verificación",
  note: "el usuario confirma el pago",
});
check("pauseForUser guarda tarea/paso/URL", state.task.includes("comprar") && state.step.includes("verificación") && state.url.includes("catalogo"));
const stateOnDisk = JSON.parse(await readFile(browser.pauseStateFile, "utf8"));
check("estado de pausa en disco con pestañas", stateOnDisk.tabs.length === 1 && stateOnDisk.activeTargetId === "tab-1");
const resumed = await browser.resumeFromPause();
check("resumeFromPause retoma donde quedó", resumed.state.step.includes("verificación") && resumed.url.includes("catalogo") && !resumed.recreatedTab);
check("estado de pausa se limpia al reanudar", !existsSync(browser.pauseStateFile));

// Reanudación con la pestaña cerrada durante la pausa: se recrea con la URL.
await browser.pauseForUser({ task: "comprar en la tienda", step: "pagar" });
tabs.delete("tab-1"); // el usuario cerró la pestaña
const recreated = await browser.resumeFromPause();
check("reanudar recrea la pestaña si se cerró", recreated.recreatedTab && recreated.url.includes("catalogo"));
let resumeEmpty = false;
try {
  await browser.resumeFromPause();
} catch (e: any) {
  resumeEmpty = /nada que reanudar/.test(e.message);
}
check("reanudar sin pausa da error claro", resumeEmpty);

// Herramientas del namespace.
check("browser_upload es consecuencial", tool("browser_upload").consequential === true);
check("browser_download es consecuencial", tool("browser_download").consequential === true);
check("browser_new_tab es consecuencial", tool("browser_new_tab").consequential === true);
check("browser_tabs lista por herramienta", (await tool("browser_tabs").run({})).includes("catalogo"));
check("browser_frames lista por herramienta", (await tool("browser_frames").run({})).includes("frame-pago"));
check("browser_frame_text lee el iframe", (await tool("browser_frame_text").run({ frameId: "frame-pago" })).includes("Widget de pago"));
check("browser_wait_network_idle por herramienta", (await tool("browser_wait_network_idle").run({ idleMs: 100 })).includes("Red ociosa"));

await browser.close();
mock.stop(true);
console.log(
  failures === 0
    ? `\nRONDA C: TODAS LAS PRUEBAS PASARON (${total}/${total})`
    : `\nRONDA C: ${failures} FALLOS de ${total}`,
);
process.exit(failures === 0 ? 0 : 1);

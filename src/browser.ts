// Navegador con sesión vía CDP (Chrome DevTools Protocol) sobre WebSocket,
// sin dependencias (capa 2 + ronda C). Perfil persistente para sesiones
// iniciadas. CAPTCHA/bloqueo: pausa y pide ayuda al usuario; nunca se evade.
// Acciones que envían datos (clic en enviar, escribir + submit) tras aprobación.
//
// Ronda C añade: descargas (Browser/Page.setDownloadBehavior + espera del
// archivo), subida de archivos (DOM.setFileInputFiles), iframes
// (Page.getFrameTree + mundo aislado por frame), espera de selector y de
// red ociosa (eventos Network.*), varias pestañas (Target.* con sesiones
// planas) y toma de control (pauseForUser/resumeFromPause con estado en
// disco). Compatible con la API de capa 2 y su mock (ws directo sin sesión).
import { spawn, type ChildProcess } from "node:child_process";
import { access, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, join } from "node:path";
import { HOME, type Namespace } from "./tools.ts";
import { wrapExternal } from "./security/injection.ts";

export interface BrowserOptions {
  cdpUrl?: string; // ws://... o http://host:puerto de un Chrome ya corriendo
  chromePath?: string; // binario para lanzar Chrome/Chromium
  profileDir?: string; // perfil persistente (cookies/sesiones)
  downloadDir?: string; // carpeta de descargas (def. home/descargas)
  pauseStateFile?: string; // estado de pausa (def. home/browser-pause.json)
  headless?: boolean;
  chromeArgs?: string[]; // args extra (p. ej. --no-sandbox en contenedor)
  fetchFn?: typeof fetch; // para descubrir el WS vía http://host:port/json
}

const CAPTCHA_PATTERNS = [
  /captcha/i,
  /are you (a )?human/i,
  /verify you are human/i,
  /verifica que eres humano/i,
  /g-recaptcha|h-captcha|turnstile/i,
  /unusual traffic|tráfico inusual/i,
  /access denied|acceso denegado/i,
];

export function detectBlock(text: string, url = ""): { blocked: boolean; reason?: string } {
  for (const re of CAPTCHA_PATTERNS) {
    if (re.test(text) || re.test(url)) {
      return { blocked: true, reason: `posible CAPTCHA/bloqueo (${re.source})` };
    }
  }
  return { blocked: false };
}

export class BrowserBlockedError extends Error {
  constructor(reason: string) {
    super(
      `Navegador pausado: ${reason}. Pide ayuda al usuario para resolverlo en la ventana; no se evade.`,
    );
  }
}

export interface BrowserTab {
  targetId: string;
  url: string;
  title: string;
  type: string;
  active: boolean;
}

export interface BrowserFrame {
  id: string;
  parentId?: string;
  url: string;
  name: string;
}

export interface DownloadResult {
  path: string;
  filename: string;
  size: number;
  guid?: string;
}

export interface BrowserPauseState {
  version: 1;
  savedAt: string;
  task: string;
  step: string;
  note?: string;
  url: string;
  activeTargetId: string | null;
  tabs: { targetId: string; url: string; title: string }[];
}

type EventHandler = (params: any, sessionId?: string) => void;

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

export class CdpBrowser {
  private ws: WebSocket | null = null;
  private seq = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private child: ChildProcess | null = null;
  private handlers = new Map<string, Set<EventHandler>>();
  private inflight = new Map<string, number>(); // requestId -> inicio
  private activeSessionId: string | null = null;
  private browserLevel = false; // socket de navegador (Target.* válido)
  activeTargetId: string | null = null;
  currentUrl = "";

  constructor(private opts: BrowserOptions = {}) {}

  get downloadDir(): string {
    return this.opts.downloadDir ?? process.env.AGENT_DOWNLOAD_DIR ?? join(HOME, "descargas");
  }

  get pauseStateFile(): string {
    return this.opts.pauseStateFile ?? join(HOME, "browser-pause.json");
  }

  // --- Eventos CDP ---------------------------------------------------------

  onEvent(method: string, handler: EventHandler): () => void {
    if (!this.handlers.has(method)) this.handlers.set(method, new Set());
    this.handlers.get(method)!.add(handler);
    return () => this.handlers.get(method)?.delete(handler);
  }

  waitForEvent(
    method: string,
    opts: { timeoutMs?: number; predicate?: (params: any) => boolean } = {},
  ): Promise<any> {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        off();
        reject(new Error(`CDP: timeout esperando evento ${method}`));
      }, opts.timeoutMs ?? 15_000);
      const off = this.onEvent(method, params => {
        if (opts.predicate && !opts.predicate(params)) return;
        clearTimeout(timeout);
        off();
        resolve(params);
      });
    });
  }

  private dispatchEvent(msg: any) {
    // Contabilidad de red para waitForNetworkIdle (ignora sockets vivos:
    // WebSocket/EventSource nunca "terminan" y bloquearían la espera).
    const p = msg.params ?? {};
    if (msg.method === "Network.requestWillBeSent") {
      if (p.type !== "WebSocket" && p.type !== "EventSource") {
        this.inflight.set(p.requestId, Date.now());
      }
    } else if (
      msg.method === "Network.loadingFinished" ||
      msg.method === "Network.loadingFailed"
    ) {
      this.inflight.delete(p.requestId);
    }
    for (const handler of this.handlers.get(msg.method) ?? []) {
      try {
        handler(p, msg.sessionId);
      } catch {}
    }
  }

  // --- Conexión ------------------------------------------------------------

  async connect(): Promise<void> {
    if (this.ws) return;
    let wsUrl = this.opts.cdpUrl ?? process.env.AGENT_CDP_URL;
    if (!wsUrl) wsUrl = await this.launchChrome();
    // http://host:puerto: se prefiere el socket de navegador
    // (/json/version) para poder usar Target.* y sesiones planas; si no
    // está, se cae al socket de la primera pestaña (/json, capa 2).
    if (wsUrl.startsWith("http")) {
      const fetchFn = this.opts.fetchFn ?? fetch;
      const base = wsUrl.replace(/\/$/, "");
      const version = await (await fetchFn(`${base}/json/version`))
        .json()
        .catch(() => null);
      if (version?.webSocketDebuggerUrl) {
        wsUrl = version.webSocketDebuggerUrl;
        this.browserLevel = true;
      } else {
        const targets = await (await fetchFn(`${base}/json`)).json();
        const page = targets.find((t: any) => t.type === "page") ?? targets[0];
        if (!page?.webSocketDebuggerUrl) throw new Error("CDP: sin pestaña disponible en /json");
        wsUrl = page.webSocketDebuggerUrl;
      }
    }
    this.ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      this.ws!.addEventListener("open", () => resolve(), { once: true });
      this.ws!.addEventListener("error", () => reject(new Error("CDP: no se pudo conectar")), {
        once: true,
      });
    });
    this.ws.addEventListener("message", ev => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`CDP ${msg.error.message}`));
        else resolve(msg.result);
      } else if (msg.method) {
        this.dispatchEvent(msg);
      }
    });
    if (this.browserLevel) {
      // Adjuntarse a la primera pestaña (o crear una) con sesión plana.
      const tabs = await this.listTabs().catch(() => [] as BrowserTab[]);
      const first = tabs.find(t => t.type === "page") ?? tabs[0];
      if (first) await this.switchTab(first.targetId);
      else await this.createTab("about:blank");
    } else {
      await this.enableDomains();
    }
  }

  private async enableDomains(): Promise<void> {
    await this.call("Page.enable");
    await this.call("Runtime.enable");
    // Network/DOM son de ronda C: si el destino no los soporta, no romper.
    await this.call("Network.enable").catch(() => {});
    await this.call("DOM.enable").catch(() => {});
  }

  private async findChrome(): Promise<string> {
    const explicit = this.opts.chromePath ?? process.env.AGENT_CHROME_PATH;
    if (explicit) return explicit;
    const candidates = [
      "chromium",
      "chromium-browser",
      "google-chrome",
      "google-chrome-stable",
      "/opt/meta-chromium/chrome",
      "/usr/bin/chromium",
      "/usr/bin/google-chrome",
    ];
    for (const candidate of candidates) {
      const paths = candidate.includes("/")
        ? [candidate]
        : (process.env.PATH ?? "").split(":").map(d => join(d, candidate));
      for (const path of paths) {
        if (await access(path, constants.X_OK).then(() => true, () => false)) return path;
      }
    }
    return "chromium"; // que el error de spawn lo diga claro
  }

  private async launchChrome(): Promise<string> {
    const chromePath = await this.findChrome();
    const profileDir =
      this.opts.profileDir ?? process.env.AGENT_BROWSER_PROFILE ?? join(HOME, "browser-profile");
    await mkdir(profileDir, { recursive: true });
    const port = Number(process.env.AGENT_CDP_PORT ?? 9222);
    const extra =
      this.opts.chromeArgs ??
      (process.env.AGENT_CHROME_ARGS ? process.env.AGENT_CHROME_ARGS.split(/\s+/).filter(Boolean) : []);
    const args = [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      ...(this.opts.headless === false ? [] : ["--headless=new"]),
      ...extra,
      "about:blank",
    ];
    this.child = spawn(chromePath, args, { stdio: "ignore" });
    const fetchFn = this.opts.fetchFn ?? fetch;
    for (let i = 0; i < 50; i++) {
      try {
        const res = await fetchFn(`http://127.0.0.1:${port}/json/version`);
        if (res.ok) return `http://127.0.0.1:${port}`;
      } catch {}
      await sleep(200);
    }
    throw new Error(`No arrancó Chrome (${chromePath}); configura AGENT_CHROME_PATH o AGENT_CDP_URL`);
  }

  // Llamada CDP. Por defecto va a la sesión de la pestaña activa;
  // sessionId: null fuerza nivel navegador (Target.*, Browser.*).
  call(
    method: string,
    params: Record<string, unknown> = {},
    opts: { sessionId?: string | null } = {},
  ): Promise<any> {
    if (!this.ws) return Promise.reject(new Error("Navegador no conectado"));
    const id = ++this.seq;
    const sessionId = opts.sessionId === undefined ? this.activeSessionId : opts.sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws!.send(
        JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }),
      );
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`CDP timeout en ${method}`));
      }, 30_000);
    });
  }

  private async evaluate(expression: string, contextId?: number): Promise<any> {
    const res = await this.call("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
      ...(contextId !== undefined ? { contextId } : {}),
    });
    if (res.exceptionDetails) {
      throw new Error(`Error en página: ${res.exceptionDetails.text ?? "desconocido"}`);
    }
    return res.result?.value;
  }

  // --- Navegación y lectura (capa 2) ----------------------------------------

  async navigate(url: string): Promise<string> {
    await this.connect();
    await this.call("Page.navigate", { url });
    await sleep(800);
    this.currentUrl = url;
    const text = await this.readText();
    const block = detectBlock(text, url);
    if (block.blocked) throw new BrowserBlockedError(block.reason!);
    return text;
  }

  async readText(): Promise<string> {
    await this.connect();
    const text = await this.evaluate(
      `document.body ? document.body.innerText.slice(0, 12000) : ""`,
    );
    return String(text ?? "");
  }

  // DOM accesible simplificado: enlaces, botones e inputs con su etiqueta.
  async readDom(): Promise<string> {
    await this.connect();
    const items = await this.evaluate(`(() => {
      const out = [];
      document.querySelectorAll('a,button,input,textarea,select,[role=button]').forEach((el, i) => {
        const label = (el.innerText || el.value || el.placeholder || el.getAttribute('aria-label') || '').trim().slice(0, 80);
        out.push(i + ': <' + el.tagName.toLowerCase() + '> ' + label + (el.href ? ' -> ' + el.href : ''));
      });
      return out.slice(0, 100).join('\\n');
    })()`);
    return String(items ?? "");
  }

  async click(selector: string): Promise<string> {
    await this.connect();
    const ok = await this.evaluate(
      `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true; })()`,
    );
    if (!ok) throw new Error(`Sin elemento para el selector ${selector}`);
    await sleep(500);
    const text = await this.readText();
    const block = detectBlock(text, this.currentUrl);
    if (block.blocked) throw new BrowserBlockedError(block.reason!);
    return text;
  }

  async type(selector: string, text: string, submit = false): Promise<string> {
    await this.connect();
    const ok = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.focus();
      el.value = ${JSON.stringify(text)};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      ${submit ? "if (el.form) el.form.requestSubmit ? el.form.requestSubmit() : el.form.submit();" : ""}
      return true;
    })()`);
    if (!ok) throw new Error(`Sin elemento para el selector ${selector}`);
    await sleep(500);
    return this.readText();
  }

  async screenshot(path?: string): Promise<string> {
    await this.connect();
    const res = await this.call("Page.captureScreenshot", { format: "png" });
    const out = path ?? join(HOME, `captura-${Date.now()}.png`);
    await mkdir(join(out, ".."), { recursive: true });
    await writeFile(out, Buffer.from(res.data, "base64"));
    return out;
  }

  // --- Pestañas (Target.*) ---------------------------------------------------
  // Con socket de navegador (http) es CDP real con sesiones planas. Con
  // socket directo de pestaña (ws://, p. ej. el mock de pruebas) Target.*
  // viaja por el mismo socket: un Chrome real lo rechazaría ahí, por eso
  // connect() prefiere siempre el socket de navegador cuando puede.

  async listTabs(): Promise<BrowserTab[]> {
    await this.connect();
    const res = await this.call("Target.getTargets", {}, { sessionId: null });
    const infos: any[] = res.targetInfos ?? res.targets ?? [];
    return infos
      .filter(t => !t.type || t.type === "page")
      .map(t => ({
        targetId: t.targetId,
        url: t.url ?? "",
        title: t.title ?? "",
        type: t.type ?? "page",
        active: t.targetId === this.activeTargetId,
      }));
  }

  async createTab(url = "about:blank"): Promise<BrowserTab> {
    await this.connect();
    const res = await this.call("Target.createTarget", { url }, { sessionId: null });
    const targetId: string = res.targetId;
    await this.switchTab(targetId);
    if (url !== "about:blank") this.currentUrl = url;
    return { targetId, url, title: "", type: "page", active: true };
  }

  async switchTab(targetId: string): Promise<void> {
    // Sin connect(): connect() mismo llama aquí al adjuntarse.
    if (!this.ws) await this.connect();
    const res = await this.call(
      "Target.attachToTarget",
      { targetId, flatten: true },
      { sessionId: null },
    );
    this.activeSessionId = res.sessionId ?? null;
    this.activeTargetId = targetId;
    await this.enableDomains();
    const url = await this.evaluate("location.href").catch(() => "");
    if (typeof url === "string" && url) this.currentUrl = url;
  }

  async closeTab(targetId: string): Promise<void> {
    await this.connect();
    await this.call("Target.closeTarget", { targetId }, { sessionId: null });
    if (targetId === this.activeTargetId) {
      this.activeTargetId = null;
      this.activeSessionId = null;
      const rest = await this.listTabs().catch(() => [] as BrowserTab[]);
      if (rest.length) await this.switchTab(rest[0].targetId);
    }
  }

  // --- Iframes ----------------------------------------------------------------

  async listFrames(): Promise<BrowserFrame[]> {
    await this.connect();
    const res = await this.call("Page.getFrameTree");
    const frames: BrowserFrame[] = [];
    const walk = (node: any, parentId?: string) => {
      if (!node?.frame) return;
      frames.push({
        id: node.frame.id,
        parentId,
        url: node.frame.url ?? "",
        name: node.frame.name ?? "",
      });
      for (const child of node.childFrames ?? []) walk(child, node.frame.id);
    };
    walk(res.frameTree);
    return frames;
  }

  // Ejecuta en un frame vía mundo aislado (Page.createIsolatedWorld) y
  // Runtime.evaluate con contextId: no toca el JS de la página.
  async evaluateInFrame(frameId: string, expression: string): Promise<any> {
    await this.connect();
    const world = await this.call("Page.createIsolatedWorld", {
      frameId,
      worldName: "agente",
      grantUniversalAccess: true,
    });
    if (world.executionContextId === undefined) {
      throw new Error(`Sin contexto de ejecución para el frame ${frameId}`);
    }
    return this.evaluate(expression, world.executionContextId);
  }

  async readTextInFrame(frameId: string): Promise<string> {
    const text = await this.evaluateInFrame(
      frameId,
      `document.body ? document.body.innerText.slice(0, 12000) : ""`,
    );
    return String(text ?? "");
  }

  // --- Esperas para sitios JS ---------------------------------------------------

  async waitForSelector(
    selector: string,
    opts: { timeoutMs?: number; intervalMs?: number; visible?: boolean } = {},
  ): Promise<boolean> {
    await this.connect();
    const timeoutMs = opts.timeoutMs ?? 10_000;
    const intervalMs = opts.intervalMs ?? 150;
    const expr = opts.visible
      ? `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; const s = getComputedStyle(el); return s.display !== 'none' && s.visibility !== 'hidden' && el.getClientRects().length > 0; })()`
      : `!!document.querySelector(${JSON.stringify(selector)})`;
    const start = Date.now();
    for (;;) {
      if (await this.evaluate(expr).catch(() => false)) return true;
      if (Date.now() - start >= timeoutMs) {
        throw new Error(`Timeout (${timeoutMs} ms) esperando selector ${selector}`);
      }
      await sleep(intervalMs);
    }
  }

  // Red ociosa: sin peticiones en vuelo durante idleMs seguidos, según los
  // eventos Network.* que se contabilizan desde connect(). Si se llama tras
  // navegar, las peticiones ya terminadas no cuentan; lo ideal es llamarla
  // justo después de disparar la acción que carga.
  async waitForNetworkIdle(
    opts: { idleMs?: number; timeoutMs?: number } = {},
  ): Promise<{ waitedMs: number; inflight: number }> {
    await this.connect();
    await this.call("Network.enable").catch(() => {});
    const idleMs = opts.idleMs ?? 500;
    const timeoutMs = opts.timeoutMs ?? 15_000;
    const start = Date.now();
    let idleSince: number | null = this.inflight.size === 0 ? start : null;
    for (;;) {
      const now = Date.now();
      if (this.inflight.size === 0) {
        idleSince ??= now;
        if (now - idleSince >= idleMs) {
          return { waitedMs: now - start, inflight: 0 };
        }
      } else {
        idleSince = null;
      }
      if (now - start >= timeoutMs) {
        throw new Error(
          `Timeout (${timeoutMs} ms) esperando red ociosa; quedan ${this.inflight.size} petición(es) en vuelo`,
        );
      }
      await sleep(50);
    }
  }

  // --- Descargas y subida de archivos -------------------------------------------

  // Fija la carpeta de descargas: Browser.setDownloadBehavior (nivel
  // navegador, con eventos) y, si el destino no lo soporta,
  // Page.setDownloadBehavior en la sesión de la pestaña.
  async setDownloadBehavior(dir = this.downloadDir): Promise<string> {
    await this.connect();
    await mkdir(dir, { recursive: true });
    try {
      await this.call(
        "Browser.setDownloadBehavior",
        { behavior: "allow", downloadPath: dir, eventsEnabled: true },
        { sessionId: null },
      );
    } catch {
      await this.call("Page.setDownloadBehavior", { behavior: "allow", downloadPath: dir });
    }
    return dir;
  }

  // Espera a que aparezca un archivo nuevo y completo en la carpeta de
  // descargas (sin sufijo .crdownload y con tamaño estable), ayudado por
  // los eventos Browser.downloadWillBegin/downloadProgress si llegan.
  async waitForDownload(
    opts: { dir?: string; timeoutMs?: number; before?: Set<string> } = {},
  ): Promise<DownloadResult> {
    const dir = opts.dir ?? this.downloadDir;
    const timeoutMs = opts.timeoutMs ?? 30_000;
    // El listener se registra antes de cualquier await: el evento puede
    // llegar mientras el clic que descarga aún está en curso.
    let guid: string | undefined;
    let suggested: string | undefined;
    const offBegin = this.onEvent("Browser.downloadWillBegin", p => {
      guid = p.guid;
      suggested = p.suggestedFilename;
    });
    await mkdir(dir, { recursive: true });
    const before = opts.before ?? new Set(await readdir(dir).catch(() => [] as string[]));
    const start = Date.now();
    try {
      for (;;) {
        const names = await readdir(dir).catch(() => [] as string[]);
        const fresh = names.filter(
          n => !before.has(n) && !n.endsWith(".crdownload") && !n.endsWith(".tmp"),
        );
        // Preferir el nombre sugerido por el evento si ya está en disco.
        const candidate = (suggested && fresh.includes(suggested) ? suggested : fresh[0]) ?? null;
        if (candidate) {
          const path = join(dir, candidate);
          const size1 = (await stat(path).catch(() => null))?.size ?? -1;
          await sleep(200);
          const size2 = (await stat(path).catch(() => null))?.size ?? -1;
          if (size1 >= 0 && size1 === size2) {
            return { path, filename: basename(path), size: size2, guid };
          }
        }
        if (Date.now() - start >= timeoutMs) {
          throw new Error(`Timeout (${timeoutMs} ms) esperando descarga en ${dir}`);
        }
        await sleep(150);
      }
    } finally {
      offBegin();
    }
  }

  // Patrón completo: fija carpeta, fotografía su contenido, dispara la
  // acción (clic que descarga) y espera el archivo.
  async downloadVia(trigger: () => Promise<unknown>, timeoutMs = 30_000): Promise<DownloadResult> {
    const dir = await this.setDownloadBehavior();
    const before = new Set(await readdir(dir).catch(() => [] as string[]));
    // Esperar desde antes de disparar: la descarga puede empezar (y su
    // evento llegar) mientras el clic aún no regresa.
    const waiting = this.waitForDownload({ dir, timeoutMs, before });
    waiting.catch(() => {});
    await trigger();
    return waiting;
  }

  // Sube archivos a un <input type=file> con DOM.setFileInputFiles.
  async uploadFiles(selector: string, files: string[]): Promise<string> {
    await this.connect();
    for (const file of files) {
      const info = await stat(file).catch(() => null);
      if (!info?.isFile()) throw new Error(`Archivo a subir no existe: ${file}`);
    }
    await this.call("DOM.enable").catch(() => {});
    const doc = await this.call("DOM.getDocument", { depth: 1 });
    const rootId = doc.root?.nodeId;
    if (!rootId) throw new Error("DOM.getDocument sin raíz");
    const found = await this.call("DOM.querySelector", { nodeId: rootId, selector });
    if (!found.nodeId) throw new Error(`Sin input de archivo para el selector ${selector}`);
    await this.call("DOM.setFileInputFiles", { files, nodeId: found.nodeId });
    return `Subidos ${files.length} archivo(s) a ${selector}: ${files.map(f => basename(f)).join(", ")}`;
  }

  // --- Toma de control: pausa y reanudación --------------------------------------
  // pauseForUser guarda en disco dónde quedó la tarea (URL, pestañas, paso)
  // y deja la ventana al usuario (p. ej. resolver un CAPTCHA o iniciar
  // sesión a mano; nunca se evade). resumeFromPause retoma en la misma
  // pestaña si sigue abierta, o recrea la pestaña con la URL guardada.

  async pauseForUser(opts: {
    task: string;
    step: string;
    note?: string;
    stateFile?: string;
  }): Promise<BrowserPauseState> {
    await this.connect();
    const tabs = await this.listTabs().catch(() => [] as BrowserTab[]);
    const url =
      (await this.evaluate("location.href").catch(() => "")) || this.currentUrl;
    const state: BrowserPauseState = {
      version: 1,
      savedAt: new Date().toISOString(),
      task: opts.task,
      step: opts.step,
      note: opts.note,
      url: String(url),
      activeTargetId: this.activeTargetId,
      tabs: tabs.map(t => ({ targetId: t.targetId, url: t.url, title: t.title })),
    };
    const file = opts.stateFile ?? this.pauseStateFile;
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, JSON.stringify(state, null, 2));
    return state;
  }

  async resumeFromPause(
    opts: { stateFile?: string; navigateIfNeeded?: boolean } = {},
  ): Promise<{ state: BrowserPauseState; url: string; recreatedTab: boolean }> {
    const file = opts.stateFile ?? this.pauseStateFile;
    const raw = await readFile(file, "utf8").catch(() => null);
    if (!raw) throw new Error(`Sin estado de pausa en ${file}: nada que reanudar`);
    const state = JSON.parse(raw) as BrowserPauseState;
    await this.connect();
    const tabs = await this.listTabs().catch(() => [] as BrowserTab[]);
    let recreatedTab = false;
    if (state.activeTargetId && tabs.some(t => t.targetId === state.activeTargetId)) {
      await this.switchTab(state.activeTargetId);
    } else if (tabs.length && state.url && tabs.some(t => t.url === state.url)) {
      await this.switchTab(tabs.find(t => t.url === state.url)!.targetId);
    } else {
      await this.createTab(state.url || "about:blank");
      recreatedTab = true;
    }
    // Si el usuario navegó a otra parte durante la pausa y se pide volver,
    // se regresa a la URL guardada; por defecto se respeta donde quedó.
    const current = String(
      (await this.evaluate("location.href").catch(() => "")) || this.currentUrl,
    );
    if (opts.navigateIfNeeded && state.url && current !== state.url) {
      await this.navigate(state.url);
    } else {
      this.currentUrl = current || state.url;
    }
    await rm(file, { force: true });
    return { state, url: this.currentUrl, recreatedTab };
  }

  async close(): Promise<void> {
    this.ws?.close();
    this.ws = null;
    this.activeSessionId = null;
    this.activeTargetId = null;
    this.child?.kill();
    this.child = null;
  }
}

export function browserNamespace(browser: CdpBrowser = new CdpBrowser()): Namespace {
  const str = { type: "string" } as const;
  const wrap = (text: string) => wrapExternal(browser.currentUrl || "browser", text).wrapped;
  return {
    name: "browser",
    description:
      "Navegador con sesión (CDP): navegar, leer DOM, clic, escribir, captura, pestañas, iframes, descargas/subidas, esperas y pausa para el usuario",
    tools: [
      {
        name: "browser_navigate",
        description: "Abre una URL en el navegador con sesión y devuelve el texto visible",
        parameters: { type: "object", properties: { url: str }, required: ["url"] },
        run: async ({ url }) => wrapExternal(url, await browser.navigate(url)).wrapped,
      },
      {
        name: "browser_dom",
        description: "Lista elementos interactivos de la página actual (enlaces, botones, inputs)",
        parameters: { type: "object", properties: {} },
        run: async () => wrap(await browser.readDom()),
      },
      {
        name: "browser_click",
        description: "Clic en un selector CSS (requiere aprobación: puede enviar datos)",
        consequential: true,
        parameters: { type: "object", properties: { selector: str }, required: ["selector"] },
        run: async ({ selector }) => wrap(await browser.click(selector)),
      },
      {
        name: "browser_type",
        description: "Escribe en un input; submit=true envía el formulario (requiere aprobación)",
        consequential: true,
        parameters: {
          type: "object",
          properties: { selector: str, text: str, submit: { type: "boolean" } },
          required: ["selector", "text"],
        },
        run: async ({ selector, text, submit = false }) =>
          wrap(await browser.type(selector, text, submit)),
      },
      {
        name: "browser_screenshot",
        description: "Captura PNG de la página actual a un archivo",
        parameters: { type: "object", properties: { path: str } },
        run: async ({ path }) => `Captura guardada en ${await browser.screenshot(path)}`,
      },
      {
        name: "browser_tabs",
        description: "Lista las pestañas abiertas (targetId, URL, título, activa)",
        parameters: { type: "object", properties: {} },
        run: async () => {
          const tabs = await browser.listTabs();
          return tabs.length
            ? tabs
                .map(t => `${t.active ? "*" : " "} ${t.targetId} ${t.url} ${t.title}`.trim())
                .join("\n")
            : "(sin pestañas)";
        },
      },
      {
        name: "browser_new_tab",
        description: "Abre una pestaña nueva con la URL dada y la deja activa (requiere aprobación)",
        consequential: true,
        parameters: { type: "object", properties: { url: str }, required: ["url"] },
        run: async ({ url }) => {
          const tab = await browser.createTab(url);
          return `Pestaña ${tab.targetId} activa en ${tab.url}`;
        },
      },
      {
        name: "browser_switch_tab",
        description: "Cambia la pestaña activa por targetId (ver browser_tabs)",
        parameters: { type: "object", properties: { targetId: str }, required: ["targetId"] },
        run: async ({ targetId }) => {
          await browser.switchTab(targetId);
          return `Pestaña activa ${targetId} en ${browser.currentUrl}`;
        },
      },
      {
        name: "browser_close_tab",
        description: "Cierra una pestaña por targetId (requiere aprobación)",
        consequential: true,
        parameters: { type: "object", properties: { targetId: str }, required: ["targetId"] },
        run: async ({ targetId }) => {
          await browser.closeTab(targetId);
          return `Pestaña ${targetId} cerrada; activa: ${browser.activeTargetId ?? "(ninguna)"}`;
        },
      },
      {
        name: "browser_frames",
        description: "Lista los frames (iframes) de la pestaña activa con su id y URL",
        parameters: { type: "object", properties: {} },
        run: async () => {
          const frames = await browser.listFrames();
          return frames.map(f => `${f.id} ${f.url} ${f.name}`.trim()).join("\n") || "(sin frames)";
        },
      },
      {
        name: "browser_frame_text",
        description: "Lee el texto visible dentro de un iframe por su frameId (ver browser_frames)",
        parameters: { type: "object", properties: { frameId: str }, required: ["frameId"] },
        run: async ({ frameId }) => wrap(await browser.readTextInFrame(frameId)),
      },
      {
        name: "browser_wait_selector",
        description: "Espera a que un selector CSS exista en la página (sitios JS)",
        parameters: {
          type: "object",
          properties: { selector: str, timeoutMs: { type: "number" } },
          required: ["selector"],
        },
        run: async ({ selector, timeoutMs }) => {
          await browser.waitForSelector(selector, { timeoutMs });
          return `Selector presente: ${selector}`;
        },
      },
      {
        name: "browser_wait_network_idle",
        description: "Espera a que la red quede ociosa (sin peticiones en vuelo)",
        parameters: {
          type: "object",
          properties: { idleMs: { type: "number" }, timeoutMs: { type: "number" } },
        },
        run: async ({ idleMs, timeoutMs }) => {
          const r = await browser.waitForNetworkIdle({ idleMs, timeoutMs });
          return `Red ociosa tras ${r.waitedMs} ms`;
        },
      },
      {
        name: "browser_download",
        description:
          "Clic en un selector que descarga un archivo y espera a que llegue completo a la carpeta de descargas (requiere aprobación)",
        consequential: true,
        parameters: {
          type: "object",
          properties: { selector: str, timeoutMs: { type: "number" } },
          required: ["selector"],
        },
        run: async ({ selector, timeoutMs }) => {
          const result = await browser.downloadVia(() => browser.click(selector), timeoutMs);
          return `Descargado ${result.filename} (${result.size} bytes) en ${result.path}`;
        },
      },
      {
        name: "browser_upload",
        description:
          "Sube archivos locales a un input[type=file] por selector CSS (requiere aprobación: envía datos)",
        consequential: true,
        parameters: {
          type: "object",
          properties: {
            selector: str,
            files: { type: "array", items: str },
          },
          required: ["selector", "files"],
        },
        run: async ({ selector, files }) => browser.uploadFiles(selector, files),
      },
      {
        name: "browser_pause",
        description:
          "Pausa la tarea guardando estado en disco (URL, pestañas, paso) para que el usuario intervenga en la ventana",
        parameters: {
          type: "object",
          properties: { task: str, step: str, note: str },
          required: ["task", "step"],
        },
        run: async ({ task, step, note }) => {
          const state = await browser.pauseForUser({ task, step, note });
          return `Pausado en ${state.url} (paso: ${state.step}). Estado guardado; el usuario puede intervenir en la ventana.`;
        },
      },
      {
        name: "browser_resume",
        description: "Reanuda tras la pausa del usuario donde quedó la tarea",
        parameters: { type: "object", properties: {} },
        run: async () => {
          const r = await browser.resumeFromPause();
          return `Reanudado: tarea "${r.state.task}", paso "${r.state.step}", en ${r.url}${r.recreatedTab ? " (pestaña recreada)" : ""}`;
        },
      },
    ],
  };
}

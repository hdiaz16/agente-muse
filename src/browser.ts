// Navegador con sesión vía CDP (Chrome DevTools Protocol) sobre WebSocket,
// sin dependencias (capa 2). Perfil persistente para sesiones iniciadas.
// CAPTCHA/bloqueo: pausa y pide ayuda al usuario; nunca se evade.
// Acciones que envían datos (clic en enviar, escribir + submit) tras aprobación.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { HOME, type Namespace } from "./tools.ts";
import { wrapExternal } from "./security/injection.ts";

export interface BrowserOptions {
  cdpUrl?: string; // ws://... de un Chrome ya corriendo con --remote-debugging-port
  chromePath?: string; // binario para lanzar Chrome/Chromium
  profileDir?: string; // perfil persistente (cookies/sesiones)
  headless?: boolean;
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

export class CdpBrowser {
  private ws: WebSocket | null = null;
  private seq = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private child: ChildProcess | null = null;
  currentUrl = "";

  constructor(private opts: BrowserOptions = {}) {}

  async connect(): Promise<void> {
    if (this.ws) return;
    let wsUrl = this.opts.cdpUrl ?? process.env.AGENT_CDP_URL;
    if (!wsUrl) wsUrl = await this.launchChrome();
    // AGENT_CDP_URL puede ser http://host:puerto: se descubre el WS en /json.
    if (wsUrl.startsWith("http")) {
      const fetchFn = this.opts.fetchFn ?? fetch;
      const targets = await (await fetchFn(`${wsUrl.replace(/\/$/, "")}/json`)).json();
      const page = targets.find((t: any) => t.type === "page") ?? targets[0];
      if (!page?.webSocketDebuggerUrl) throw new Error("CDP: sin pestaña disponible en /json");
      wsUrl = page.webSocketDebuggerUrl;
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
      }
    });
    await this.call("Page.enable");
    await this.call("Runtime.enable");
  }

  private async launchChrome(): Promise<string> {
    const chromePath =
      this.opts.chromePath ?? process.env.AGENT_CHROME_PATH ?? "chromium";
    const profileDir =
      this.opts.profileDir ?? process.env.AGENT_BROWSER_PROFILE ?? join(HOME, "browser-profile");
    await mkdir(profileDir, { recursive: true });
    const port = Number(process.env.AGENT_CDP_PORT ?? 9222);
    const args = [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      ...(this.opts.headless === false ? [] : ["--headless=new"]),
      "about:blank",
    ];
    this.child = spawn(chromePath, args, { stdio: "ignore" });
    const fetchFn = this.opts.fetchFn ?? fetch;
    for (let i = 0; i < 50; i++) {
      try {
        const res = await fetchFn(`http://127.0.0.1:${port}/json/version`);
        if (res.ok) return `http://127.0.0.1:${port}`;
      } catch {}
      await new Promise(r => setTimeout(r, 200));
    }
    throw new Error(`No arrancó Chrome (${chromePath}); configura AGENT_CHROME_PATH o AGENT_CDP_URL`);
  }

  call(method: string, params: Record<string, unknown> = {}): Promise<any> {
    if (!this.ws) return Promise.reject(new Error("Navegador no conectado"));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws!.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`CDP timeout en ${method}`));
      }, 30_000);
    });
  }

  private async evaluate(expression: string): Promise<any> {
    const res = await this.call("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Error en página: ${res.exceptionDetails.text ?? "desconocido"}`);
    }
    return res.result?.value;
  }

  async navigate(url: string): Promise<string> {
    await this.connect();
    await this.call("Page.navigate", { url });
    await new Promise(r => setTimeout(r, 800));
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
    await new Promise(r => setTimeout(r, 500));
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
    await new Promise(r => setTimeout(r, 500));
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

  async close(): Promise<void> {
    this.ws?.close();
    this.ws = null;
    this.child?.kill();
    this.child = null;
  }
}

export function browserNamespace(browser: CdpBrowser = new CdpBrowser()): Namespace {
  const str = { type: "string" } as const;
  return {
    name: "browser",
    description: "Navegador con sesión (CDP): navegar, leer DOM, clic, escribir, captura",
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
        run: async () => wrapExternal(browser.currentUrl || "browser", await browser.readDom()).wrapped,
      },
      {
        name: "browser_click",
        description: "Clic en un selector CSS (requiere aprobación: puede enviar datos)",
        consequential: true,
        parameters: { type: "object", properties: { selector: str }, required: ["selector"] },
        run: async ({ selector }) =>
          wrapExternal(browser.currentUrl || "browser", await browser.click(selector)).wrapped,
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
          wrapExternal(
            browser.currentUrl || "browser",
            await browser.type(selector, text, submit),
          ).wrapped,
      },
      {
        name: "browser_screenshot",
        description: "Captura PNG de la página actual a un archivo",
        parameters: { type: "object", properties: { path: str } },
        run: async ({ path }) => `Captura guardada en ${await browser.screenshot(path)}`,
      },
    ],
  };
}

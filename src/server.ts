import type { Provider, ToolCall } from "./provider.ts";
import { createApp, type App } from "./app.ts";
import type { AgentEvent } from "./loop.ts";

// Servidor web sin dependencias (Bun.serve):
//   GET  /              interfaz de chat
//   POST /api/chat      {message} → SSE con eventos del turno
//   POST /api/approve   {id, approved} → resuelve una tarjeta de aprobación
//   GET  /api/status    estado del agente, tareas, hooks
//   GET  /api/history   historial de la sesión
export interface ServerHandle {
  port: number;
  app: App;
  stop(): void;
}

const PAGE = `<!doctype html>
<html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Agente</title>
<style>
  body{font-family:system-ui,sans-serif;max-width:760px;margin:0 auto;padding:16px;background:#111;color:#eee}
  #log{display:flex;flex-direction:column;gap:10px;margin-bottom:16px}
  .msg{padding:10px 14px;border-radius:14px;white-space:pre-wrap;line-height:1.45}
  .user{background:#1d4ed8;align-self:flex-end}
  .agent{background:#262626;align-self:flex-start}
  .tool{background:#1a1a1a;color:#9ca3af;font-size:.85em;align-self:flex-start}
  .approval{background:#3f2d04;border:1px solid #b45309;align-self:stretch}
  .approval button{margin-right:8px;padding:6px 14px;border-radius:8px;border:0;cursor:pointer}
  form{display:flex;gap:8px} input{flex:1;padding:12px;border-radius:12px;border:1px solid #444;background:#1a1a1a;color:#eee}
  button.send{padding:12px 20px;border-radius:12px;border:0;background:#1d4ed8;color:#fff;cursor:pointer}
</style></head><body>
<h2>Agente personal</h2>
<div id="log"></div>
<form id="f"><input id="i" placeholder="Escribe tu mensaje…" autocomplete="off">
<button class="send">Enviar</button></form>
<script>
const log=document.getElementById('log'), form=document.getElementById('f'), input=document.getElementById('i');
function add(cls,text){const d=document.createElement('div');d.className='msg '+cls;d.textContent=text;log.appendChild(d);d.scrollIntoView();return d;}
form.onsubmit=async e=>{
  e.preventDefault();
  const message=input.value.trim(); if(!message)return;
  input.value=''; add('user',message);
  const res=await fetch('/api/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({message})});
  const reader=res.body.getReader(), dec=new TextDecoder(); let buf='';
  while(true){
    const {done,value}=await reader.read(); if(done)break;
    buf+=dec.decode(value,{stream:true});
    const parts=buf.split('\\n\\n'); buf=parts.pop();
    for(const part of parts){
      if(!part.startsWith('data: '))continue;
      const ev=JSON.parse(part.slice(6));
      if(ev.type==='tool_call')add('tool','🔧 '+ev.name+' '+JSON.stringify(ev.args));
      else if(ev.type==='handoff')add('tool','📥 '+ev.text);
      else if(ev.type==='final')add('agent',ev.text);
      else if(ev.type==='approval'){
        const card=add('approval','⚠ Aprobación: '+ev.name+' '+JSON.stringify(ev.args)+'\\n');
        for(const [label,ok] of [['Permitir',true],['Rechazar',false]]){
          const b=document.createElement('button');b.textContent=label;
          b.onclick=async()=>{await fetch('/api/approve',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:ev.id,approved:ok})});card.remove();};
          card.appendChild(b);
        }
      }
    }
  }
};
</script></body></html>`;

export async function startServer(opts: {
  provider: Provider;
  providerFactory?: () => Provider;
  port?: number;
}): Promise<ServerHandle> {
  const pendingApprovals = new Map<string, (ok: boolean) => void>();
  let approvalSeq = 0;
  let eventSink: ((event: AgentEvent | object) => void) | null = null;

  const app = await createApp({
    provider: opts.provider,
    providerFactory: opts.providerFactory,
    approve: (call: ToolCall) =>
      new Promise<boolean>(resolve => {
        const id = `ap-${++approvalSeq}`;
        pendingApprovals.set(id, resolve);
        eventSink?.({ type: "approval", id, name: call.name, args: call.args });
        setTimeout(() => {
          if (pendingApprovals.delete(id)) resolve(false);
        }, 5 * 60_000);
      }),
    onEvent: event => eventSink?.(event),
    onProactive: messages => messages.forEach(m => eventSink?.({ type: "handoff", text: `🔔 ${m}` })),
  });
  app.startBackground();

  const server = Bun.serve({
    port: opts.port ?? Number(process.env.PORT ?? 3000),
    async fetch(req) {
      const url = new URL(req.url);

      if (url.pathname === "/" && req.method === "GET") {
        return new Response(PAGE, { headers: { "Content-Type": "text/html; charset=utf-8" } });
      }

      if (url.pathname === "/api/status") {
        return Response.json({
          ok: true,
          depth: app.agent.depth,
          historyMessages: app.agent.history.length,
          pendingDelegates: app.agent.pendingDelegates,
          scheduledJobs: app.scheduler.jobs.length,
          hooks: app.hooks.hooks.length,
        });
      }

      if (url.pathname === "/api/history") {
        return Response.json(app.agent.history);
      }

      if (url.pathname === "/api/approve" && req.method === "POST") {
        const { id, approved } = await req.json();
        const resolve = pendingApprovals.get(id);
        if (!resolve) return Response.json({ ok: false, error: "aprobación desconocida" }, { status: 404 });
        pendingApprovals.delete(id);
        resolve(Boolean(approved));
        return Response.json({ ok: true });
      }

      if (url.pathname === "/api/chat" && req.method === "POST") {
        const { message } = await req.json();
        const stream = new ReadableStream({
          async start(controller) {
            const enc = new TextEncoder();
            const send = (event: object) =>
              controller.enqueue(enc.encode(`data: ${JSON.stringify(event)}\n\n`));
            eventSink = send;
            try {
              await app.agent.turn(String(message ?? ""));
              if (app.agent.pendingDelegates > 0) {
                await app.agent.waitForDelegates();
                await app.agent.turn("Integra los resultados de fondo y resume.");
              }
            } catch (e: any) {
              send({ type: "final", text: `ERROR: ${e.message}` });
            } finally {
              eventSink = null;
              controller.close();
            }
          },
        });
        return new Response(stream, {
          headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
        });
      }

      return new Response("No encontrado", { status: 404 });
    },
  });

  return {
    port: server.port,
    app,
    stop() {
      app.stopBackground();
      server.stop(true);
    },
  };
}

// Arranque directo: bun run src/server.ts
if (import.meta.main) {
  const { OpenAICompatibleProvider, MockProvider } = await import("./provider.ts");
  const { AGENT_BASE_URL, AGENT_API_KEY, AGENT_MODEL } = process.env;
  const provider =
    AGENT_BASE_URL && AGENT_API_KEY && AGENT_MODEL
      ? new OpenAICompatibleProvider(AGENT_BASE_URL, AGENT_API_KEY, AGENT_MODEL)
      : new MockProvider([
          { text: "Modo mock: configura AGENT_BASE_URL, AGENT_API_KEY y AGENT_MODEL.", toolCalls: [] },
        ]);
  const handle = await startServer({ provider });
  console.log(`Agente web en http://localhost:${handle.port}`);
}

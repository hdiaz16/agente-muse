# Agente — prototipo personal

Arnés de agente estilo Muse, construido desde cero en Bun + TypeScript,
sin dependencias: loop, contexto en capas, herramientas con carga diferida,
skills como playbooks, memoria en archivos Markdown, compuerta de
aprobación, sub-agentes, tareas programadas, hooks, proactividad e
interfaz web.

## Estado de fases

- ✅ **Fase 1 — Núcleo:** loop, contexto en capas + compactación, herramientas
  core, skills, memoria curada, aprobación, proveedor OpenAI-compatible + mock.
- ✅ **Fase 2 — Herramientas y ruteo:** namespace `web` diferido
  (web_search sin llave vía DuckDuckGo Lite o Brave con
  `AGENT_SEARCH_API_KEY`; web_fetch con extracción de texto), namespace
  `files` (list_dir, search_text), ruteo documentado API-primero /
  navegador-al-final (`src/routing.ts`, con punto de extensión), skills
  `investigacion-web` y `seguimiento-pendientes`.
- ✅ **Fase 3 — Fondo y proactividad:** herramienta `delegate`
  (sub-agente con contexto aislado, profundidad máx. 2, handoff al
  terminar), scheduler persistido en `home/cron.json` (cada X minutos u
  hora fija, condición de término, registro de corridas), hooks de
  archivo/carpeta/URL por hash, proactividad con verificación de frescura,
  deduplicación, horario 06:30–21:30 y decisiones registradas, memoria
  profunda (notas diarias + `recall` por palabras clave).
- ✅ **Fase 4 — Interfaz web:** servidor Bun sin dependencias con chat,
  streaming de eventos por SSE, tarjetas de aprobación en la interfaz,
  `/api/status` y `/api/history`. La CLI sigue funcionando.

Pendiente solo de Hector: conectar un modelo real con su API key
(ver abajo). Todo lo demás funciona y está probado con mock.

## Correr

```bash
bun run test     # suite completa (fases 1-4) con modelo mock, sin API key
bun run start    # chat en terminal
bun run server   # interfaz web en http://localhost:3000 (PORT para cambiar)
```

## Conectar un modelo real

Cualquier API compatible con OpenAI (Kimi, DeepSeek, OpenAI, Foundry).
Copia `.env.example` a `.env` o exporta las variables:

```bash
AGENT_BASE_URL=https://api.moonshot.ai/v1 \
AGENT_API_KEY=tu-llave \
AGENT_MODEL=kimi-k3.1-pro \
bun run start        # o: bun run server
```

Sin esas variables corre en modo mock. Ninguna llave va en el repo.

## Arquitectura

```
src/
  provider.ts   cliente de modelo (OpenAI-compatible) + mock
  context.ts    constructor de contexto en capas + compactación
  routing.ts    ruteo API-primero, navegador al final (punto de extensión)
  tools.ts      registro de herramientas, namespaces diferidos, core
  web.ts        namespace web: web_search, web_fetch
  files.ts      namespace files: list_dir, search_text
  memory.ts     memoria profunda: notas diarias, recall
  scheduler.ts  tareas programadas (home/cron.json)
  hooks.ts      vigilancia archivo/URL por hash (home/hooks.json)
  proactive.ts  ítems candidatos, frescura, dedup, horario, decisiones
  delegate.ts   sub-agentes con contexto aislado (profundidad máx. 2)
  registry.ts   ensamblado de namespaces con dependencias inyectadas
  app.ts        agente principal + trabajo en fondo (CLI y web)
  loop.ts       loop del agente, compuerta de aprobación, handoffs
  index.ts      chat en terminal
  server.ts     interfaz web (Bun.serve, SSE, aprobaciones)
  test*.ts      pruebas por fase con MockProvider
home/           SOUL.md, USER.md, MEMORY.md, PROACTIVE_PREFERENCES.md,
                memory/ (notas diarias), cron.json, hooks.json,
                proactive-log.json (se crean al usarse)
skills/         playbooks (skill.yaml + SKILL.md)
docs/           documentos de arquitectura del arnés
```

## Cómo trabaja el fondo

CLI y servidor comparten `createApp`: cada minuto corren las tareas
vencidas del scheduler, se revisan los hooks (solo avisan si algo cambió)
y se evalúa la proactividad. Los resultados llegan al agente como
handoffs y se integran al siguiente turno; los avisos proactivos se
muestran de inmediato. Sin nada que amerite, silencio.

## Pruebas

Cada fase tiene su prueba con modelo mock y fetch falso donde aplica;
las de fases 3 y 4 usan un `AGENT_HOME` temporal para no tocar la
memoria real:

```bash
bun run src/test.ts
bun run src/test-fase2.ts
AGENT_HOME=$(mktemp -d) bun run src/test-fase3.ts
AGENT_HOME=$(mktemp -d) bun run src/test-fase4.ts
```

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

- ✅ **Capa 1 — Conectores:** correo IMAP/SMTP genérico, Gmail y Google
  Calendar por API con token, GitHub REST (repos, issues, PRs, commits,
  push de archivos). Lecturas libres, escrituras tras aprobación, estado
  por conector. Probado con servidores mock locales.
- ✅ **Capa 2 — Navegador con sesión:** cliente CDP sobre WebSocket sin
  dependencias (navegar, DOM accesible, clic, escribir, captura), perfil
  persistente, detección de CAPTCHA/bloqueo que pausa y pide ayuda (nunca
  evade). Clic y escribir tras aprobación.
- ✅ **Capa 3 — Memoria automática:** consolidación diaria (resumen,
  promoción a MEMORY.md, contradicciones con registro de reemplazos en
  `home/memory/replacements.json`), personas/grupos con índice, búsqueda
  TF-IDF local con citas y embeddings opcionales por API si hay clave.
- ✅ **Capa 4 — Seguridad:** bóveda AES-GCM en disco (clave maestra por
  entorno), secretos nunca en el contexto ni en salidas (redacción),
  permisos por acción/destino/monto con alcances y auditoría
  (`home/audit.log`), anti-inyección (contenido externo etiquetado y
  advertido), destinos permitidos por tarea.
- ✅ **Capa 5 — Infraestructura:** supervisor con reinicio automático y
  reanudación de trabajos tras reinicio, notificaciones webhook/correo con
  ventana horaria, respaldos diarios del home con rotación, empaquetado
  `bun build --compile`, servicio systemd de ejemplo y guía de despliegue
  (`docs/despliegue.md`).
- ✅ **Capa 6 — Pulido:** widgets en el chat web (tarjetas, opciones
  tocables, listas), metas/seguimiento con panel, feed personal según
  `home/FEED_PROMPT.md`, voz TTS/STT como interfaz opcional por API.

Pendiente solo de Hector: conectar un modelo real con su API key
(ver abajo) y las credenciales de los conectores que quiera usar.
Todo lo demás funciona y está probado con mock.

## Correr

```bash
bun run test        # suite completa (fases 1-4 + capas 1-6) con mocks
bun run start       # chat en terminal
bun run server      # interfaz web en http://localhost:3000 (PORT para cambiar)
bun run supervisor  # supervisor: relanza el servidor si cae
bun run compile     # binarios ./agente y ./agente-supervisor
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
  connectors/   capa 1: correo IMAP/SMTP, Gmail, Calendar, GitHub
  browser.ts    capa 2: navegador con sesión vía CDP
  memory-auto.ts capa 3: consolidación, personas/grupos, TF-IDF
  security/     capa 4: bóveda, redacción, permisos, anti-inyección
  infra.ts      capa 5: supervisor, notificaciones, respaldos
  product.ts    capa 6: widgets, metas, feed, voz opcional
  test*.ts      pruebas por fase y capa con mocks locales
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

Cada fase y capa tiene su prueba con modelo mock y servidores locales
de prueba (IMAP/SMTP, HTTP, WebSocket CDP); las que tocan memoria usan
un `AGENT_HOME` temporal:

```bash
bun run test   # todo: fases 1-4 + capas 1-6
AGENT_HOME=$(mktemp -d) bun run src/test-capa1.ts   # una capa suelta
```

## Rondas de endurecimiento A–F (12 dic 2026)

- **A Robustez**: idempotencia persistente con claves (pending/done, falla
  cerrado sin reconciliar), límites de tokens/costo por tarea y día con
  freno, registro estructurado JSONL consultable (`log_query`,
  `usage_report`), pruebas de caos (SIGKILL, red caída, escritura fallida).
- **B Conectores**: OAuth 2.0 Google con PKCE y refresco (tokens en bóveda),
  MIME completo (multipart, adjuntos, hilos, borradores), Drive/Docs,
  Telegram, Facebook/Instagram Graph, Lugares; 429 con Retry-After y
  backoff, escrituras idempotentes por clave.
- **C Navegador**: pestañas, iframes, espera de selector/red, descargas y
  subidas por CDP, pausa para toma de control con reanudación.
- **D Memoria**: embeddings locales sin API (hashing+TF-IDF+SVD ligera),
  olvido/expiración, banco de evaluaciones `bun run eval` (14 casos dorados).
- **E Seguridad**: herencia de permisos (sub-agente ⊆ padre), home cifrado
  en reposo AES-256-GCM con rotación de clave, defensas anti-inyección y
  anti-exfiltración, pruebas adversariales y de fugas.
- **F Producto**: PWA instalable con Web Push VAPID + cifrado aes128gcm,
  voz STT/TTS opcional, multiusuario con roles y memoria aislada.

```bash
bun run test   # fases 1-4 + capas 1-6 + rondas A-F
bun run eval   # banco de evaluaciones (regresiones)
```

La prueba con modelo real (API key) se hace al último, con el agente ya
endurecido.

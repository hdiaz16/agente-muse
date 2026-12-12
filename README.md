# Agente — prototipo personal

Arnés de agente estilo Muse, construido desde cero: loop, contexto en
capas, herramientas con carga diferida, skills como playbooks, memoria en
archivos Markdown y compuerta de aprobación.

## Correr

```bash
bun run test    # prueba con modelo mock, sin API key
bun run start   # chat en terminal
```

## Conectar un modelo real

Cualquier API compatible con OpenAI (Kimi, DeepSeek, OpenAI, Foundry):

```bash
AGENT_BASE_URL=https://api.moonshot.ai/v1 \
AGENT_API_KEY=tu-llave \
AGENT_MODEL=kimi-k3.1-pro \
bun run start
```

## Estructura

```
src/
  provider.ts   cliente de modelo (OpenAI-compatible) + mock
  context.ts    constructor de contexto en capas + compactación
  tools.ts      registro de herramientas, namespaces diferidos, skills
  loop.ts       loop del agente + compuerta de aprobación
  index.ts      chat en terminal
  test.ts       prueba de humo sin API key
home/           SOUL.md, USER.md, MEMORY.md, PROACTIVE_PREFERENCES.md
skills/         playbooks (skill.yaml + SKILL.md)
```

## Fases siguientes

2. Más herramientas (búsqueda web, navegador) y ruteo API-primero.
3. Sub-agentes con contexto aislado, tareas programadas, hooks, proactividad.
4. Interfaz de chat web.

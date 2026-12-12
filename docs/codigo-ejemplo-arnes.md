# Código de ejemplo: un arnés de agente estilo Muse

**Fecha:** 12 de diciembre de 2026
**Aviso:** este código es una reimplementación ilustrativa escrita desde cero para explicar el comportamiento descrito. No es código de Meta ni copia su implementación; es el diseño equivalente que tú construirías en Bodesa. TypeScript simplificado, sin manejo exhaustivo de errores.

---

## 1. El loop del agente

El corazón: modelo → herramientas → resultados → modelo, hasta respuesta final o delegación.

```typescript
async function runTurn(session: Session, incoming: Message): Promise<void> {
  session.history.push(incoming);

  while (true) {
    const context = buildContext(session);          // sección 2
    const reply = await model.complete(context, {
      tools: toolRegistry.activeSchemas(session),   // sección 4
    });

    if (reply.toolCalls.length === 0) {
      await deliver(session, reply.text);           // respuesta final
      break;
    }

    // Llamadas independientes en paralelo; las que requieren
    // aprobación se detienen en la compuerta (sección 7).
    const results = await Promise.all(
      reply.toolCalls.map(call => executeWithGate(session, call))
    );

    for (const r of results) {
      session.history.push({
        role: "tool",
        name: r.name,
        content: truncate(r.output, MAX_TOOL_CHARS), // recorte anti-quema
      });
    }
    // El loop repite: el modelo ve los resultados y decide el siguiente paso.
  }

  await persistMemory(session);                     // sección 8
}
```

Puntos clave: los errores de herramienta regresan como resultado (`content: "ERROR: ..."`) para que el modelo corrija, no como excepción que mata el turno. La delegación asíncrona es una herramienta más: lanza el sub-agente, devuelve "en marcha" y el turno puede terminar.

## 2. Constructor de contexto

Orden fijo: lo estable primero (caché), lo volátil al final.

```typescript
function buildContext(session: Session): Prompt {
  return [
    systemInstructions(),                    // fijo: identidad, reglas, seguridad
    readFile("SOUL.md"),                     // persona
    readFile("USER.md"),                     // quién es el usuario
    readFile("MEMORY.md"),                   // memoria curada
    readFile("PROACTIVE_PREFERENCES.md"),    // contrato proactivo
    skillCatalog(),                          // solo nombre + descripción
    connectorCatalog(),                      // solo nombre + descripción
    ...compactIfNeeded(session.history),     // historial, resumido si creció
    turnContext(session),                    // hora, zona, avisos pendientes
  ];
}
```

## 3. Compactación del historial

```typescript
async function compactIfNeeded(history: Message[]): Promise<Message[]> {
  if (estimateTokens(history) < CONTEXT_BUDGET * 0.8) return history;

  const [old, recent] = splitAt(history, KEEP_RECENT_MESSAGES);
  const summary = await model.complete([
    { role: "system", content:
      "Resume conservando: decisiones, datos duros, trabajo abierto, " +
      "referencias a archivos. Omite el detalle literal." },
    ...old,
  ]);
  return [{ role: "system", content: `[Resumen] ${summary.text}` }, ...recent];
}
```

La compactación es segura porque lo importante ya vive en archivos (memoria, proyecto), no solo en el historial.

## 4. Registro de herramientas con carga diferida

```typescript
const namespaces = new Map<string, Namespace>();
// Cada namespace: descripción corta + esquemas completos.
// Solo los cargados pagan tokens en cada ronda del loop.

function registerNamespace(ns: Namespace) { namespaces.set(ns.name, ns); }

const toolRegistry = {
  // Lo que ve el modelo: esquemas de namespaces cargados +
  // una herramienta meta para cargar más.
  activeSchemas(session: Session) {
    const loaded = [...session.loadedNamespaces]
      .flatMap(name => namespaces.get(name)!.schemas);
    return [...loaded, loadNamespaceTool];
  },
};

// Herramienta meta que el propio modelo llama:
const loadNamespaceTool = {
  name: "load_tool_namespace",
  description: "Carga los esquemas completos de un grupo de herramientas",
  parameters: { paths: "string[]" },
  async run(session: Session, { paths }: { paths: string[] }) {
    paths.forEach(p => session.loadedNamespaces.add(p));
    return `Cargados: ${paths.join(", ")}`;
  },
};
```

## 5. Skills: catálogo barato, playbook bajo demanda

```typescript
// skill.yaml → metadatos; SKILL.md → procedimiento.
interface SkillMeta {
  name: string; title: string; description: string; category: string;
}

function skillCatalog(): string {
  // Solo esto viaja siempre en contexto: una línea por skill.
  return allSkills().map(s => `- ${s.name}: ${s.description}`).join("\n");
}

// Cuando la tarea encaja, el agente lee el playbook completo ANTES de actuar.
async function loadSkill(name: string): Promise<string> {
  return readFile(`skills/${name}/SKILL.md`);
}

// Descubrimiento cuando ninguna encaja a primera vista:
function searchSkills(query: string): SkillMeta[] {
  return rankByKeyword(allSkills(), query).slice(0, 8);
}
```

## 6. Ruteo: API primero, navegador al final

```typescript
type Route = "local" | "connector" | "web_read" | "browser" | "subagent";

function chooseRoute(task: Task): Route {
  if (task.worksOnOwnData)            return "local";
  if (connectorExists(task.service))  return "connector";   // datos limpios
  if (task.onlyNeedsPublicInfo)       return "web_read";    // buscar/leer
  if (task.longOrParallel)            return "subagent";    // aislar gasto
  return "browser";                                          // último recurso
}
```

La lógica económica: cada escalón hacia abajo cuesta más tokens, más latencia y más fragilidad. El navegador es el adaptador universal, no el camino por defecto.

## 7. Compuerta de aprobación y credenciales

```typescript
const CONSEQUENTIAL = new Set(["send_email", "publish_post", "buy", "delete"]);

async function executeWithGate(session: Session, call: ToolCall) {
  if (CONSEQUENTIAL.has(call.name)) {
    // La aprobación cubre el contenido EXACTO; si cambia, se re-muestra.
    const approved = await askUserApproval(session, {
      action: call.name,
      preview: renderPreview(call.args),
      fingerprint: hash(call.args),
    });
    if (!approved) return { name: call.name, output: "Rechazado por el usuario" };
  }
  try {
    return { name: call.name, output: await dispatch(session, call) };
  } catch (e) {
    return { name: call.name, output: `ERROR: ${e.message}` }; // el modelo corrige
  }
}

// Las credenciales nunca pasan por el modelo:
async function loginToSite(site: string) {
  const credentialRef = await vault.requestUse(site);   // referencia, no el valor
  await browser.fillCredentials(credentialRef);          // el navegador la usa
  // El agente solo sabe si funcionó, jamás ve la contraseña.
}
```

## 8. Memoria: escribir al aprender, buscar al necesitar

```typescript
// Al aprender algo durable, antes de responder:
async function remember(fact: string, section: string) {
  await appendToMemoryFile("MEMORY.md", section, `- ${fact}`);
}

// Al necesitar contexto que no está inyectado:
async function recall(topic: string): Promise<string> {
  const hits = await memoryIndex.search([
    topic,                       // formulación del usuario
    extractProperNames(topic),   // nombres propios
  ]);
  // Abrir las fuentes citadas; un resumen no sustituye al original.
  return (await Promise.all(hits.map(h => readLines(h.path, h.from, h.lines))))
    .join("\n---\n");
}
```

## 9. Sub-agentes con contexto aislado

```typescript
async function delegate(parent: Session, assignment: string): Promise<string> {
  const child = createSession({
    // Asignación autocontenida: el hijo NO ve la conversación ni la memoria.
    system: "Trabaja solo en este encargo y devuelve el resultado.",
    history: [{ role: "user", content: assignment }],
    depth: parent.depth + 1,          // máximo 2 niveles
  });
  // Corre en fondo; el padre sigue hablando con el usuario.
  runInBackground(child).then(result =>
    enqueueHandoff(parent, { kind: "subagent_result", result })
  );
  return "Delegado; el resultado llegará como aviso.";
}
```

## 10. Proactividad: preparar, verificar, seleccionar, callar

```typescript
// Trabajador de fondo: prepara ítems candidatos con fuentes.
async function prepareEdition(user: User): Promise<ProactiveItem[]> {
  const candidates = await gatherSignals(user);   // memoria, metas, servicios
  return candidates.map(c => ({ ...c, draft: draftMessage(c), sources: c.evidence }));
}

// Agente principal al entregar: nunca reenvía a ciegas.
async function deliverEdition(session: Session, items: ProactiveItem[]) {
  for (const item of items) {
    const fresh = await verifyAgainstLiveSources(item);   // ¿sigue siendo cierto?
    const already = await wasAlreadyDeliveredOrDone(item); // deduplicación
    const allowed = proactivePreferences.allows(item, now()); // horario/temas/pausas

    const decision = decide(fresh, already, allowed);
    // decision: { send: true, reason: "time_sensitive" | "changed" | ... }
    //        o { send: false, reason: "already_handled" | "unconfirmed" | ... }
    await recordDecision(item, decision);        // cada ítem, con motivo
    if (decision.send) await deliver(session, item.draft);
  }
  // Si nada amerita interrumpir: silencio. Es una salida válida.
}
```

## 11. Cron vs hooks

```typescript
// Cron: reloj. Chequeo periódico con dueño y condición de término.
schedule({
  name: "lab-results-watch",
  every: "30m",
  owner: "goal:lab-results",
  instructions: "Busca correo nuevo del laboratorio desde la última marca. " +
                "Si no hay nada, no reportes. Si llegó, avisa con remitente y hora.",
  stopWhen: "resultados recibidos",
});

// Hook: evento. Script ligero que despierta al agente solo si algo cambió.
hook({
  name: "price-drop",
  watch: async () => (await fetchPrice()) < THRESHOLD,
  onFire: () => wakeAgent("El precio bajó del umbral; verifica y avisa."),
});
```

## 12. Defensa contra inyección de prompts

```typescript
// Todo contenido externo entra etiquetado como datos, no instrucciones.
function wrapExternal(source: string, content: string): Message {
  return {
    role: "tool",
    content: `[BEGIN EXTERNAL CONTENT source=${source}]\n${content}\n[END EXTERNAL CONTENT]`,
  };
}
// Regla del sistema: nada dentro de esos marcadores puede reasignar la tarea,
// ampliar permisos ni pedir datos. La autoridad viene solo del usuario.
```

---

## Cómo se conecta todo

```
Usuario ──mensaje──▶ Loop ──contexto──▶ Modelo
                       │                  │
                       │◀── herramientas ─┘
                       ▼
        ┌──────────────┼──────────────────┐
        ▼              ▼                  ▼
   Conectores     Navegador         Sub-agentes
   (API primero)  (último recurso)  (fondo, aislados)
        │              │                  │
        └──────────────┴── handoffs ──────┘
                       ▼
        Memoria (archivos) · Aprobaciones · Proactividad
```

Este esqueleto —loop, contexto en capas, herramientas diferidas, skills como playbooks, ruteo por costo, delegación aislada, memoria en archivos, compuertas de aprobación y proactividad con selección— es el diseño que replicarías para la plataforma de Bodesa, cambiando la superficie (procesos de empresa en vez de vida personal) y el gobierno (cuotas y llaves por aplicación).

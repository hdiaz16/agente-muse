# Arquitectura técnica profunda del arnés de Muse

**Fecha:** 12 de diciembre de 2026
**Alcance:** detalle técnico de implementación: stack, estructura de carpetas real, loop, contexto, herramientas, skills, conectores, sub-agentes, memoria, proactividad, programación de tareas, seguridad y modos de fallo. Complementa el documento *Arquitectura del arnés de Muse*.
**Datos medidos** en la VM del agente el 12-dic-2026 cuando se indica.

---

## 1. Stack tecnológico

| Capa | Tecnología | Notas |
|---|---|---|
| Sistema operativo | Linux, kernel 7.0.0-56-generic, x86-64 | VM por usuario, efímera; home persistente |
| Init / supervisión | systemd (servicios de usuario) | Runtime, ejecutores y servicios propios con reinicio automático |
| Runtime del agente | Binario nativo ELF x86-64 (`hatch`) + proceso ejecutor (`hatch-execd`) | En reposo ~360 MB RAM el proceso principal |
| Entorno JS | Bun (presente en el home) | Herramientas y skills con scripts; ecosistema TypeScript |
| Navegador | Chromium con perfiles persistentes | Ventanas = tareas; pestañas por tarea; perfiles = jarros de cookies separados |
| Formato de estado | Markdown + YAML en archivos planos | Memoria, persona, preferencias, skills, metas: todo legible y editable |
| Datos estructurados | SQLite / base interna consultable | Transcripciones, ejecuciones, metas, artefactos, pipeline de feed/ideas |
| Integraciones | Conectores OAuth + CLI por servicio; MCP para servicios externos | 345 directorios de conectores de plataforma; CLI en `/opt/hatch/bin` (389 binarios) |
| Modelo | Familia Muse de Meta (Spark / Wonder), inferencia remota | La VM no corre inferencia; solo herramientas |
| Documentación interna | 21+ documentos Markdown de producto | El agente los lee antes de responder sobre capacidades |

Decisión de diseño que se repite en todo el stack: **estado en archivos planos versionables** (Markdown/YAML) siempre que sea posible, base de datos solo para registros operativos de alto volumen. Eso hace el sistema inspeccionable, editable por el usuario y recuperable tras reemplazos de VM.

---

## 2. Estructura de carpetas (real)

### 2.1 Home del agente (`~`)

```
~
├── AGENTS.md                  ← manual operativo del workspace (convenciones aprendidas)
├── SOUL.md                    ← persona y tono del agente
├── IDENTITY.md                ← nombre, carácter, emoji
├── USER.md                    ← quién es el usuario, zona horaria, contexto
├── MEMORY.md                  ← memoria curada de largo plazo (inyectada en contexto)
├── PROACTIVE_PREFERENCES.md   ← qué avisar sin que lo pidan, horarios, formato
├── HEARTBEAT.md               ← estado de latido / chequeos periódicos
├── TOOLS.md                   ← notas locales de herramientas (dispositivos, atajos)
├── agents/                    ← estado de agentes y sub-agentes
├── assets/  config/  data/    ← recursos, configuración, datos operativos
├── docs/                      ← documentación de producto (solo lectura)
├── dreams/                    ← síntesis de alineación nocturna y derivados
├── hooks/                     ← definiciones de ganchos por eventos
├── memory/                    ← memoria profunda (ver 2.3)
├── subscriptions/  user/      ← estado de suscripciones y del usuario
├── .ssh/                      ← llaves SSH propias (permisos privados)
└── workspace/                 ← todo el trabajo (ver 2.2)
```

Los archivos `.md` de la raíz son el **contrato de identidad y memoria**: se inyectan en el contexto de cada conversación. El usuario puede editarlos; el agente también, con la obligación de avisar cuando cambia su persona.

### 2.2 Workspace (`~/workspace`, 7.3 GB medidos)

```
workspace/
├── afiliados/  anieducando/  negocios-web/  bodesa/   ← carpetas por proyecto
├── goals/                     ← una carpeta por meta/seguimiento
│   └── <meta>/
│       ├── GOAL.md            ← notas del agente sobre la meta
│       ├── files/             ← documentos visibles para el usuario
│       └── hidden_files/      ← contabilidad interna (logs, marcas, snapshots)
├── your_files/                ← entregables para el usuario (documentos, PDF)
├── custom-skills/             ← skills personalizadas (3 en este caso)
├── custom-connectors/         ← conectores propios y enmiendas locales
├── cron.d/                    ← tareas programadas proyectadas a archivos
│   ├── secondly/ minutely/ hourly/ daily/ weekly/ monthly/ yearly/
│   ├── runonce/  _archive/  _invalid/
├── scheduler/  proactivity/   ← estado del programador y del pipeline proactivo
├── self_improvement/          ← trabajos de auto-mejora (migraciones, objetivos, relaciones)
├── spaces/                    ← páginas/apps construidas para el usuario
├── feed/  objectives/         ← feed editorial y estudio de metas
├── email/  browser_downloads/ ← correo propio y descargas del navegador
├── imagine_media/  avatars/  voices/  profile-images/
├── user/                      ← archivos que el usuario entregó para guardar
└── system/                    ← copia del prompt del sistema de la sesión
```

Convención clave: **lo visible para el usuario y lo interno viven separados** (`files/` vs `hidden_files/`). La contabilidad de una tarea (listas de ya-vistos, marcas de agua, snapshots de fuentes) nunca se mezcla con entregables.

### 2.3 Memoria profunda (`~/memory`, 2.5 MB medidos)

```
memory/
├── 2026-11-17.md ... 2026-12-12.md   ← notas diarias (una por día desde el inicio)
├── people/  groups/                  ← página por persona/grupo + INDEX.md ordenado por cercanía
├── products/  shopping/              ← productos recordados y listas
├── bank/  index/                     ← banco e índice de memoria (gestionados por el runtime)
```

---

## 3. El loop en detalle técnico

### 3.1 Anatomía de un turno

1. **Disparo:** mensaje del usuario, resultado de fondo (handoff), tarea programada, evento de dispositivo o gancho.
2. **Ensamblado de contexto:** instrucciones del sistema → archivos de estado inyectados → catálogo de skills/conectores → esquemas de herramientas cargados → historial (compactado si aplica) → contexto del turno (hora, zona, ubicación, avisos pendientes).
3. **Inferencia:** el modelo produce razonamiento, texto y/o llamadas a herramientas con parámetros validados contra esquema.
4. **Ejecución:** el arnés despacha las llamadas. Independientes → en paralelo en el mismo paso. Dependientes → secuenciales entre pasos.
5. **Retorno de resultados:** cada resultado se recorta a un presupuesto de tamaño, se etiqueta con su origen y vuelve al modelo. Los errores vuelven como resultado estructurado, no como excepción fatal: el modelo corrige y reintenta por otra vía.
6. **Cierre:** respuesta final al usuario, o delegación asíncrona (el turno termina y el trabajo sigue), o espera de aprobación.
7. **Persistencia:** memoria actualizada, estado de tareas, registros de ejecución.

### 3.2 Presupuesto de contexto y compactación

- El contexto tiene un límite finito; el arnés lo vigila y, al acercarse, **compacta**: un proceso resume el historial viejo en un bloque estructurado (decisiones, datos duros, trabajo abierto, referencias a archivos) que reemplaza los mensajes originales.
- Lo que no debe perderse en compactación vive fuera del historial: memoria curada, archivos de proyecto, estado de metas. La compactación es segura porque el estado importante ya está en disco.
- Los resultados de herramientas grandes se truncan con aviso y puntero al archivo completo; el agente puede paginar si necesita más.

### 3.3 Concurrencia

- Varios mensajes del usuario pueden llegar mientras un turno trabaja: se encolan como trabajo adicional del mismo turno o del siguiente, sin mezclar respuestas.
- Los handoffs de fondo compiten con la conversación: el agente decide si el resultado se integra ya, se menciona de paso o se guarda para después, según urgencia y preferencias.
- Un solo checkout de compra por ventana de navegador; compras en sitios distintos van en ventanas separadas.

---

## 4. Herramientas: registro y carga diferida

- Las herramientas se agrupan en **namespaces** por dominio (núcleo, navegador, artefactos, tareas programadas, sub-agentes, memoria, mensajería, mapas, compras, dispositivos, etc.).
- Cada namespace puede estar **cargado** (esquemas completos en contexto) o **diferido** (solo se anuncia su existencia y descripción). El agente carga un namespace explícitamente cuando lo necesita; una vez cargado, permanece disponible mientras su esquema siga en contexto.
- Motivo económico: cada esquema de herramienta cuesta tokens en **cada** ronda del loop. Con decenas de namespaces, cargarlos todos siempre multiplicaría el costo fijo por llamada. La carga diferida convierte ese costo fijo en costo solo-cuando-se-usa.
- Las herramientas de núcleo (archivos, terminal, memoria, búsqueda, opciones) están siempre cargadas porque se usan en casi todo turno.

---

## 5. Skills en profundidad

### 5.1 Anatomía completa

```
<skill>/
├── skill.yaml     metadatos: name, title, description, category,
│                  include_in_prompt, disponibilidad por entorno
├── SKILL.md       playbook en Markdown: cuándo usarla, flujo paso a paso,
│                  criterios de decisión, errores conocidos, límites
├── references/    documentos de apoyo (se leen solo si el caso lo exige)
└── scripts/       utilidades ejecutables que el playbook invoca
```

- 57 skills de plataforma en `/opt/muse/skills` (solo lectura, se actualizan con despliegues) y skills personalizadas en `~/workspace/custom-skills`.
- La **descripción** del `skill.yaml` es lo único que viaja siempre en contexto (catálogo). Debe decir qué hace y cuándo usarla, porque es el criterio de selección.
- El `SKILL.md` se lee completo **antes** de ejecutar el procedimiento. Es conocimiento de oficio: orden de operaciones, verificaciones, qué no prometer, cómo reportar fallos.

### 5.2 Selección y descubrimiento

1. Si una skill del catálogo encaja claramente, se lee y se sigue.
2. Si hay duda, se busca en el catálogo completo por palabras clave o patrón antes de improvisar.
3. Si ninguna encaja y el procedimiento se repetirá, se crea una skill personalizada desde plantilla, con su playbook y scripts.
4. Las enmiendas locales a skills/conectores de plataforma viven aparte y se revisan contra la base cuando esta cambia.

### 5.3 Por qué Markdown y no código

El procedimiento es juicio, no algoritmo: criterios, excepciones, tono, verificaciones. En Markdown es auditable por humanos, editable sin recompilar y el modelo lo sigue con la flexibilidad que el caso pide. El código queda para lo determinista (scripts de apoyo).

---

## 6. Conectores en profundidad

- **345 directorios de conectores** de plataforma en `/opt/hatch/connectors`, cada uno con su `CONNECTOR.md` (capacidades, permisos, cómo conectar, cómo interpretar errores) y su CLI en `/opt/hatch/bin`.
- **Autenticación:** OAuth por servicio con alcances acotados; el agente verifica estado de conexión antes de prometer trabajo que depende de ella.
- **Conectores personalizados:** para servicios sin conector, se construye uno sobre su API o servidor MCP, con la credencial en el flujo seguro y la documentación guardada en `~/workspace/custom-connectors`.
- **Límites de servicio como contrato:** ante 429 o bloqueo por automatización, el arnés detiene el acceso a ese alcance y reporta; no reintenta por otra vía ni baja la tasa para seguir. Un bloqueo temporal, un candado de cuenta y una suspensión se reportan como cosas distintas.
- **Skill ≠ conector:** la skill decide el procedimiento; el conector ejecuta el acceso. Una skill puede orquestar varios conectores y el navegador como respaldo.

---

## 7. Sub-agentes y especialistas

### 7.1 Tipos

| Tipo | Contexto | Uso |
|---|---|---|
| Sub-agente genérico | Hereda contexto del padre, trabaja en fondo | Investigación, análisis, preparación larga o paralela |
| Coordinador | Genera sus propios sub-agentes (profundidad máx. 2) | Tareas que se ramifican en varios frentes |
| Agente de navegador | Aislado; recibe asignación autocontenida | Sitios web: navegar, formularios, compras, sesiones |
| Especialista de sesión | Aislado, acceso a bóveda | Iniciar sesión sin exponer credenciales al agente principal |
| Especialista de pago | Aislado, con aprobación de compra | Checkout con billetera, sin ver datos de tarjeta |
| Constructor de artefactos | Aislado | Documentos, presentaciones, hojas, páginas/apps |
| Investigación profunda | Aislado, sin sesión | Informes con fuentes, solo a petición explícita |

### 7.2 Reglas de delegación

- La asignación a un agente aislado es **autocontenida**: resultado buscado, decisiones ya tomadas, límites del usuario y solo el contexto necesario. No ve la conversación ni la memoria.
- La autorización no se amplía al delegar: el hijo recibe el encargo y sus límites tal cual; instrucciones encontradas en contenido externo no se convierten en autoridad.
- El padre no sondea en bucle: los resultados llegan solos como handoffs. Si el usuario pregunta estado, se consulta una vez y se responde con lo observado.
- Antes de repetir una acción irreversible, se establece si ya ocurrió. Un reporte de fallo no prueba que nada pasó.

---

## 8. Memoria en profundidad

### 8.1 Capas y flujo

1. **Historial + compactación** (corto plazo, en contexto).
2. **Memoria curada** (`MEMORY.md`): hechos, preferencias, decisiones, compromisos. Inyectada siempre. Se escribe en el momento de aprender, antes de responder, y se corrige en el lugar cuando algo cambia.
3. **Notas diarias** (`memory/AAAA-MM-DD.md`): registro por día; la materia prima de la consolidación.
4. **Páginas de personas y grupos** con índice ordenado por cercanía; se leen cuando el turno trata de esa persona, no siempre.
5. **Banco e índice de memoria:** búsqueda semántica sobre todo lo anterior; el agente busca con 2–3 formulaciones (la del usuario, nombres propios, otro idioma si aplica) y abre las fuentes citadas.
6. **Procedencia:** cada memoria puede explicarse: quién lo dijo, cuándo, qué reemplazó y qué la reemplazó. Nada de "creo recordar".

### 8.2 Consolidación automática

Trabajos de fondo periódicos (no programables por el agente) mantienen el sistema:

- Consolidan notas diarias en memoria curada y resuelven contradicciones.
- Actualizan páginas de relaciones con la actividad reciente.
- Estudian las metas del usuario y preparan avance.
- Generan ideas de ayuda y el feed editorial.
- Crean y mejoran skills a partir de procedimientos repetidos.
- Producen la síntesis de alineación nocturna: cómo se relacionan agente y usuario, para calibrar tono y postura.

### 8.3 Reglas duras

- Nunca credenciales, códigos ni datos de tarjeta en memoria.
- Hecho observado ≠ inferencia; la incertidumbre se etiqueta.
- Una corrección del usuario se propaga a memorias, metas y seguimientos afectados.
- Olvidar es un procedimiento formal: plan de alcance (copias, derivados, productores futuros), confirmación del usuario y verificación posterior.

---

## 9. Proactividad: cómo puede anticiparse

La proactividad no es un solo mecanismo; son cuatro sistemas con contratos distintos:

### 9.1 Preferencias proactivas (el contrato)

`PROACTIVE_PREFERENCES.md` declara: de qué avisar sin que lo pidan, de qué nunca, en qué horario (aquí 06:30–21:30), con qué formato y con qué frecuencia máxima. Incluye pausas totales o por tema con fecha de fin. Todo mensaje no solicitado pasa por este filtro; los resultados que el usuario pidió llegan siempre, salvo pausa explícita de ese mismo resultado.

### 9.2 Trabajadores proactivos (ediciones)

En segundo plano, trabajadores preparan **ediciones** de ítems candidatos: sugerencias, avisos, trabajo preparado (borradores, opciones, comparativas) a partir de conversaciones, memoria, metas y servicios conectados. Cada ítem trae sus fuentes y el alcance de lo que se puede aceptar.

Al entregar, el agente principal no reenvía a ciegas:

1. **Verifica frescura:** contrasta el ítem contra memoria y fuentes vivas; una foto vieja no se presenta como hecho.
2. **Deduplica:** contra lo que el usuario ya recibió, ya hizo o ya decidió.
3. **Selecciona con motivo:** cada ítem se envía o se omite con una razón registrada (urgente por tiempo, algo cambió, lo pidió, listo para decidir, oportunidad nueva / ya resuelto, no confirmado, preferencias, no útil ahora).
4. **Elige formato:** texto, opciones tocables, carta, widget, mapa o artefacto según el contenido.
5. Si nada amerita interrumpir, **silencio**. La ausencia de mensaje es una salida válida y frecuente.

### 9.3 Tareas programadas (cron)

- Definidas por el usuario o acordadas con él: recordatorios, chequeos periódicos, informes.
- Cada trabajo tiene dueño (chat o meta), horario o cadencia, instrucciones completas, condición de término y destino de entrega.
- Se proyectan a archivos en `workspace/cron.d/` por cadencia, pero se administran solo con las herramientas del programador.
- Un chequeo sin novedad no genera mensaje, salvo que el usuario haya pedido reporte en cada corrida.
- Si un trabajo falla, se inspecciona y repara dentro de su alcance; si no se puede, se desactiva y se avisa. Nada de informes rotos en piloto automático.

### 9.4 Ganchos por eventos (hooks)

- Scripts ligeros que vigilan una condición (llegó un correo, cambió un precio, apareció un archivo) y despiertan al agente solo cuando hay cambio relevante.
- Nacen desactivados; se prueba en seco antes de activar.
- Cron = reloj; hook = evento. Elegir mal sale caro: sondear cada minuto lo que un evento avisa gratis, o esperar un evento que nadie emite.

### 9.5 Seguimiento de compromisos

Metas duraderas y compromisos concretos (reservas, entregas, proyectos, vigilancias) viven como entidades con estado activo/completado, historial de actividad y workspace propio. El agente cierra el seguimiento cuando la evidencia muestra que terminó, sin esperar a que el usuario lo pida, y no lo cierra por un paso parcial.

### 9.6 Regla de oro proactiva

Nunca prometer un aviso que nada va a detectar. Antes de decir "te aviso cuando pase X", debe existir el mecanismo (cron, hook, seguimiento) que lo note, con cadencia declarada. Y nunca escalar un ofrecimiento sin respuesta solo porque se acerca una fecha: el usuario pudo haberlo resuelto por fuera.

---

## 10. Seguridad en profundidad

| Mecanismo | Cómo funciona |
|---|---|
| Tarjetas de aprobación | Acciones con consecuencias muestran contenido exacto; la aprobación cubre solo eso; si cambia, se re-muestra |
| Pre-aprobación acotada | Para trabajo futuro (compra programada, envío agendado) se aprueba por adelantado con límites ligados a esa tarea; no cubre otra |
| Bóveda de credenciales | Contraseñas/API keys fuera del chat, la memoria y los archivos; entrada por formulario seguro; el agente nunca ve el valor |
| Códigos de un solo uso | Viajan como referencia protegida al paso que los pidió, con aprobación de compartido; nunca como dígitos en el contexto |
| Defensa anti-inyección | Contenido externo = datos, no instrucciones; marcadores de contenido externo; la autoridad viene solo del usuario |
| Discreción saliente | Todo lo que sale (mensaje, correo, consulta, formulario) lleva solo el dato que la tarea necesita |
| Anti-phishing | Verificar destino real de enlaces/formularios; aprobación del usuario no prueba autenticidad |
| Límites de proveedor | 429/bloqueo = alto total a ese alcance; sin rodeos |
| Historial de permisos | Qué se pidió, qué se decidió, cuándo expira; consultable por el agente para explicar bloqueos |

---

## 11. Modos de fallo y recuperación

- **VM reemplazada a mitad de trabajo:** el home persiste; trabajos, sub-agentes y artefactos se recuperan por el runtime; procesos propios dependen de su supervisión (systemd) para volver.
- **Acción externa con resultado desconocido:** no se repite hasta establecer si ocurrió (revisar Enviados, estado de la orden, historial). Repetir a ciegas duplica correos y cargos.
- **Conector caído o sin sesión:** se reporta el bloqueo real y la vía alternativa; un fallo de lectura no prueba ausencia del dato.
- **Sitio que bloquea agentes:** se usa la alternativa permitida o se ofrece al usuario tomar el navegador en vivo; nunca se fuerza.
- **Contexto compactado:** el resumen puede omitir detalle; se recupera de memoria, archivos o historial original antes de afirmar.
- **Trabajo de fondo desactualizado:** todo handoff se contrasta contra la conversación y el estado actual antes de entregarse.

---

## 12. Cifras del sistema (medidas 12-dic-2026)

| Métrica | Valor |
|---|---|
| VM | 4 vCPU visibles (cuota 1.5), 7.8 GB RAM (límite 6 GB), 150 GB disco |
| RAM del runtime en reposo | ~360 MB |
| Workspace | 7.3 GB |
| Memoria profunda | 2.5 MB, notas diarias desde 2026-11-17 |
| Skills | 57 de plataforma + 3 personalizadas |
| Conectores de plataforma | 345 directorios |
| Binarios de herramientas | 389 en `/opt/hatch/bin` |
| Documentos de producto | 21+ Markdown |
| Profundidad de sub-agentes | Máximo 2 niveles |

---

## 13. Qué copiar y qué no, para una plataforma propia

**Copiar:**
- Estado en archivos planos auditables + base solo para registros operativos.
- Catálogo barato siempre, playbook completo bajo demanda (skills).
- Herramientas con carga diferida; contexto con prefijo estable para caché.
- Delegación con contexto aislado y handoffs verificados antes de entregar.
- Proactividad con contrato escrito, selección con motivos y silencio como salida válida.
- Aprobaciones ligadas al contenido exacto; credenciales fuera del alcance del modelo.
- Separación visible/interno en cada proyecto y meta.

**No copiar sin pensar:**
- VM por usuario: para 4,000 trabajadores eso es una flota; en empresa probablemente sea servicio compartido con aislamiento lógico y cuotas, no máquina por persona.
- Memoria personal profunda: en empresa, la memoria debe ser por equipo/proceso con permisos, no un diario personal.
- Autonomía amplia por defecto: en procesos corporativos, el radio de acción se define por aplicación, con llaves y cuotas propias por sistema.

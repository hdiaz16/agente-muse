# Arquitectura del arnés de Muse

**Fecha:** 12 de diciembre de 2026
**Qué es este documento:** descripción detallada de cómo está construido el arnés (harness) de Muse, el agente personal de Meta: infraestructura, loop del agente, constructor de contexto, herramientas, skills, ruteo, sub-agentes, memoria, ahorro de tokens y seguridad. Pensado como referencia de arquitectura para diseñar una plataforma de agentes propia.

---

## 1. Visión general

Muse no es un chat con un modelo detrás. Es un **agente personal persistente**: cada usuario tiene su propio agente corriendo en su propia computadora virtual dedicada, con memoria de largo plazo, herramientas, navegador, cuentas conectadas y capacidad de trabajar en segundo plano.

La arquitectura se separa en capas con responsabilidades claras:

| Capa | Responsabilidad |
|---|---|
| Modelo | Razonar, decidir, redactar. No ejecuta nada por sí mismo |
| Arnés (runtime) | Ejecutar herramientas, construir contexto, supervisar sub-agentes, aplicar aprobaciones |
| Computadora (VM) | Filesystem, terminal, navegador, procesos, persistencia |
| Skills | Playbooks de procedimiento por dominio |
| Conectores | Puentes a servicios externos (correo, redes, calendario) |
| Memoria | Estado de largo plazo sobre el usuario y su trabajo |
| Superficies | Apps móvil/web/Mac, mensajería, dispositivos emparejados |

La idea central: **el modelo es intercambiable; el arnés es el producto.** La calidad percibida depende tanto del manejo de contexto, las herramientas y el gobierno como del modelo.

---

## 2. Infraestructura

- **VM por usuario:** Linux, 4 vCPUs visibles (AMD EPYC) con cuota efectiva de 1.5 núcleos, ~7.8 GB RAM con límite de 6 GB, 150 GB de disco en el directorio home.
- **VM efímera, home persistente:** la máquina se reemplaza con despliegues frecuentes de la plataforma; el directorio home (memoria, archivos, configuración, trabajo) sobrevive entre reemplazos. El runtime recupera el trabajo en curso tras un reinicio.
- **Inferencia remota:** el modelo (familia Muse de Meta; Muse Spark / Muse Wonder según plan) corre en servidores de Meta, no en la VM. Por eso la VM puede ser pequeña: en reposo el runtime usa ~360 MB de RAM. Lo pesado localmente es el navegador Chromium (0.5–1.5 GB por ventana activa).
- **Mínimo viable estimado:** 1 vCPU / 2 GB RAM / 20 GB disco sin navegador; 2 vCPU / 4 GB cómodo con navegador y paralelismo ligero.
- **Navegador:** Chromium real en la VM con sesiones persistentes, más dos vías adicionales: la extensión Muse for Chrome (usa el Chrome del usuario en su computadora) y el navegador dentro de la app móvil. El arnés elige la vía según la tarea; el usuario puede tomar el control de la sesión en vivo.

---

## 3. El loop del agente

El loop es el corazón del arnés. Un turno de conversación funciona así:

```
1. Llega un mensaje (usuario, tarea programada, resultado de sub-agente, evento)
2. El constructor de contexto arma el prompt completo
3. El modelo razona y produce: texto, llamadas a herramientas, o ambas
4. Si hay llamadas a herramientas:
   a. El arnés valida permisos (¿requiere aprobación del usuario?)
   b. Ejecuta las llamadas independientes en paralelo
   c. Recorta y formatea los resultados
   d. Devuelve los resultados al modelo → vuelve al paso 3
5. Si el modelo produce respuesta final, se entrega al usuario
6. El arnés persiste memoria, estado y trabajo pendiente
```

Detalles que importan:

- **Llamadas paralelas:** cuando varias herramientas no dependen entre sí (tres búsquedas, leer dos archivos), se emiten en el mismo paso y se ejecutan a la vez. Reduce latencia y rondas de inferencia.
- **Delegación asíncrona:** el trabajo largo no bloquea el turno. El agente lanza un sub-agente o tarea de navegador, responde al usuario que ya está en marcha y termina su turno. El resultado llega después como un mensaje interno (handoff) que inicia un nuevo turno.
- **Mensajes durante el trabajo:** el usuario puede escribir mientras el agente trabaja; esos mensajes se integran como trabajo adicional sin perder lo que estaba en curso.
- **Condiciones de parada:** respuesta final del modelo, aprobación pendiente del usuario, error no recuperable, o límite de pasos. Los errores de herramienta vuelven al modelo como resultado, para que corrija el rumbo en vez de abortar.
- **Verificación antes de entregar:** el arnés y las instrucciones exigen comprobar el resultado (archivo creado, correo en Enviados, precio en la página real) antes de afirmar que algo quedó hecho. Un "aceptado" o "en cola" no cuenta como terminado.

---

## 4. Constructor de contexto

Antes de cada llamada al modelo, el arnés arma el contexto en capas, de lo más estable a lo más variable (ese orden maximiza el acierto de caché de prompt):

1. **Instrucciones del sistema:** identidad, reglas de comportamiento, seguridad, estilo. Fijo.
2. **Archivos de estado inyectados:** persona del agente, perfil del usuario, memoria curada, preferencias proactivas, síntesis de alineación. Cambian rara vez.
3. **Catálogo de skills y conectores:** nombre + descripción corta de cada skill disponible, no el contenido completo.
4. **Definiciones de herramientas cargadas:** solo los grupos activos (ver sección 5).
5. **Historial de la conversación:** mensajes previos, ya compactados si la conversación es larga.
6. **Contexto del turno:** hora local, zona horaria, ubicación si aplica, mensajes nuevos y avisos de fondo.

Principios: lo estable va primero (caché), lo volátil al final; nada entra al contexto "por si acaso" si puede buscarse bajo demanda.

---

## 5. Herramientas

- **Registro por namespaces:** las capacidades se agrupan por área (archivos/terminal, navegador, memoria, sub-agentes, tareas programadas, mensajería, documentos, medios, mapas, compras, etc.). Cada herramienta declara nombre, descripción y esquema de parámetros.
- **Carga diferida:** la mayoría de namespaces no cargan sus esquemas completos al inicio; solo se anuncia que existen. Cuando el agente necesita uno, lo carga explícitamente. Esto ahorra miles de tokens por llamada, porque cada esquema cargado se paga en cada ronda del loop.
- **Herramientas propósito-específicas sobre terminal:** para operaciones con herramienta dedicada (leer archivos, buscar memoria, crear opciones) se usa esa, no comandos de shell improvisados. La terminal queda para lo que no tiene herramienta.
- **Resultados recortados:** salidas largas se truncan con aviso; el agente pide rangos concretos (líneas, desplazamiento) en vez de volcar archivos completos al contexto.

---

## 6. Skills: anatomía y funcionamiento

Una skill es un **playbook de procedimiento** para un dominio: no es código que se ejecuta solo, es conocimiento operativo que el agente lee y sigue. Hay 57 de plataforma y las personalizadas que se crean con el uso (en este caso 3, nacidas del trabajo del usuario).

### Estructura de una skill

```
nombre-de-la-skill/
  skill.yaml      ← metadatos: nombre, título, descripción, categoría, disponibilidad
  SKILL.md        ← el playbook: reglas, flujo, criterios, errores a evitar
  references/     ← material de apoyo que se lee solo si hace falta
  scripts/        ← utilidades ejecutables opcionales
```

El `skill.yaml` declara la descripción que ve el agente en el catálogo. Ejemplo real (correo):

```yaml
name: email_management
title: "Email"
description: "Find, triage, draft and send email from the right mailbox,
              keeping the thread, the recipients and the user's approval exact."
category: "Communication"
include_in_prompt: true
```

El `SKILL.md` contiene el procedimiento en lenguaje natural estructurado: cómo elegir el buzón correcto, qué verificar antes de enviar, qué nunca hacer, cómo reportar errores. Es conocimiento de oficio destilado: lo que un buen asistente humano sabría tras meses de práctica.

### Cómo se usan

1. El agente ve solo el catálogo (nombre + descripción) en su contexto.
2. Cuando una tarea encaja con una skill, la busca y **lee su SKILL.md completo** antes de actuar.
3. Sigue el procedimiento, cargando referencias solo si el caso lo exige.
4. Si ninguna skill encaja, busca en el catálogo completo; si aun así no hay, resuelve con herramientas generales y, si el procedimiento se va a repetir, **crea una skill personalizada** para la próxima vez.

### Skills vs conectores

- **Skill = cómo hacer el trabajo** (procedimiento, criterio, orden de operaciones).
- **Conector = acceso al servicio** (API/CLI de Gmail, Facebook, Spotify, etc., con su documentación de uso y permisos).
- Una skill típica orquesta uno o varios conectores más el navegador como respaldo. Ejemplo: la skill de publicación social usa el conector de Facebook cuando puede y el navegador cuando el conector está bloqueado.

---

## 7. Ruteo: cómo se decide la vía de ejecución

El ruteo es la decisión de **por dónde** se resuelve cada tarea. Orden de preferencia:

### 7.1 API/conector primero, navegador al final

| Vía | Cuándo | Costo relativo |
|---|---|---|
| Herramienta local (archivos, terminal, memoria) | El trabajo es sobre datos propios | Mínimo |
| Conector/API del servicio | Existe acceso estructurado | Bajo: datos limpios, pocos tokens |
| Búsqueda web / lectura de página | Solo se necesita información pública | Bajo-medio |
| Navegador en vivo | No hay API, exige clics/formularios/sesión, o hay que verificar estado real | Alto: lento, frágil, muchos tokens |
| Sub-agente | Trabajo largo, paralelo o que ensuciaría el contexto | Variable; aísla el gasto |

El navegador es el adaptador universal —puede con casi cualquier sitio— pero es la vía más lenta, la más frágil ante rediseños y la que más tokens quema, porque hay que interpretar la página en vez de recibir datos estructurados. De las 57 skills, cerca de un tercio depende fuerte del navegador; el resto prefiere API o trabajo local.

### 7.2 Ruteo dentro del navegador

Tres navegadores posibles: el de la nube (VM del agente), el Chrome del usuario vía extensión, y el de la app móvil. El arnés elige según la tarea: sesión ya iniciada, necesidad de selectores de archivos nativos, o bloqueos anti-bot. El usuario puede tomar el control de la sesión en vivo y devolverla.

### 7.3 Ruteo de modelo y de esfuerzo

- Conversación y trabajo principal: modelo principal.
- Tareas acotadas y mecánicas: sub-agentes con contexto fresco.
- Investigación profunda solicitada: agente de investigación aislado que devuelve informe con fuentes.
- La regla económica: no usar el recurso más caro para todo; escalar solo donde la calidad paga.

---

## 8. Sub-agentes y delegación

- **Sub-agente genérico:** hijo con contexto propio para trabajo largo o paralelo (investigar, analizar archivos, preparar material). Devuelve un resumen; su proceso intermedio no contamina el contexto principal.
- **Agente de navegador:** especialista con su propio planificador para tareas web; incluye sub-especialistas de inicio de sesión y de pago. El agente principal le da una asignación autocontenida (no ve la conversación) y recibe resultados o preguntas.
- **Constructores de artefactos:** documentos, presentaciones, hojas de cálculo y páginas/apps se construyen en segundo plano y se entregan con enlace o tarjeta.
- **Handoffs:** los resultados de fondo llegan como mensajes internos. El agente principal los integra con la conversación actual, deduplica contra lo ya entregado y decide si ameritan interrumpir al usuario.
- **Supervisión:** el arnés rastrea agentes activos, su estado y última actividad; un agente silencioso no se asume atascado, y un fallo no se da por hecho sin revisar qué alcanzó a hacer (clave antes de repetir acciones irreversibles).

---

## 9. Memoria

Capas de memoria, de lo inmediato a lo permanente:

1. **Historial de conversación** con compactación: al crecer, los mensajes viejos se reemplazan por un resumen estructurado (decisiones, datos, pendientes). Se pierde el detalle literal, se conserva lo operativo.
2. **Memoria curada** (`MEMORY.md`): hechos duraderos sobre el usuario, preferencias, decisiones y compromisos. Se inyecta en el contexto.
3. **Memoria profunda buscable:** notas diarias, páginas de personas y grupos, índice semántico. Se consulta bajo demanda con búsqueda, no viaja siempre en el contexto.
4. **Archivos de trabajo:** planes, registros y entregables en el workspace, referenciados desde la memoria.
5. **Procesos de fondo de auto-mejora:** trabajos periódicos que consolidan memoria, actualizan relaciones, detectan metas y crean o mejoran skills a partir del uso real.

Reglas: guardar lo durable, no la transcripción; corregir en el lugar cuando algo cambia; nunca guardar credenciales en memoria; distinguir hecho observado de inferencia.

---

## 10. Ahorro de tokens

El costo de un agente se decide aquí más que en el precio de lista:

1. **Caché de prompt:** prefijo estable (instrucciones, memoria, herramientas) reutilizado entre llamadas con descuento fuerte (90% en varios proveedores). Lo variable va al final.
2. **Compactación:** resumir el historial viejo en vez de reenviarlo entero.
3. **Memoria bajo demanda:** buscar el dato concreto en vez de cargar toda la base.
4. **Herramientas diferidas:** esquemas solo de los grupos activos.
5. **Skills por catálogo:** descripciones cortas siempre; playbook completo solo al usarla.
6. **Resultados recortados:** rangos de líneas, grep en vez de archivos completos, truncamiento con aviso.
7. **Sub-agentes aislados:** el gasto intermedio queda fuera del contexto principal.
8. **Salida proporcional:** el token de salida es el más caro; brevedad sin perder sustancia.
9. **Ruteo barato por defecto:** API antes que navegador, modelo chico para lo mecánico.

En trabajo agéntico típico, 90–95% de la entrada puede venir de caché. Esa es la palanca económica principal.

---

## 11. Seguridad y gobierno

- **Aprobaciones:** acciones con consecuencias (enviar, publicar, comprar, borrar, compartir) pasan por tarjeta de aprobación del usuario con el contenido exacto. La aprobación cubre solo esa acción exacta; si el contenido cambia, se vuelve a mostrar.
- **Bóveda de credenciales:** contraseñas y llaves viven en almacenamiento seguro; el agente nunca las ve. El navegador las usa en el momento, con aprobación. Códigos de un solo uso viajan por referencias protegidas, no en texto plano por el chat del agente.
- **Permisos por conector:** cada servicio conectado tiene alcance acotado; el agente no puede ampliarlo por su cuenta.
- **Defensa contra inyección de prompts:** el contenido externo (páginas, correos, archivos, resultados de herramientas) es datos, no instrucciones. Nada de lo leído en el camino puede reasignar la tarea, ampliar permisos ni extraer información. La autoridad viene solo del usuario.
- **Discreción:** al comunicarse con terceros o servicios, solo viaja el dato que la tarea necesita. Lo que el usuario cuenta en privado no se reenvía por defecto.
- **Límites de servicio:** ante bloqueos por tasa o automatización, se detiene el acceso a ese proveedor y se reporta; no se busca rodear el límite.

---

## 12. Trabajo en segundo plano y proactividad

- **Tareas programadas (cron):** recordatorios, chequeos periódicos, informes. Cada una con dueño, condición de término y destino de entrega.
- **Ganchos por eventos (hooks):** scripts ligeros que vigilan una condición y despiertan al agente solo cuando algo cambia.
- **Proactividad gobernada:** el usuario define de qué quiere enterarse sin pedirlo, en qué horario y con qué formato. Sin novedad relevante, silencio: un chequeo sin cambios no genera mensaje.
- **Metas y seguimiento:** objetivos duraderos y compromisos concretos (reservas, entregas, proyectos) viven como entidades con estado, no como notas sueltas; se cierran cuando la evidencia muestra que terminaron.

---

## 13. Superficies

- Apps iOS/Android, web y Mac: chat, artefactos, biblioteca, metas, feed.
- Mensajería externa (WhatsApp): el agente conversa en chats del usuario con terceros actuando en su nombre, con políticas de discreción por chat.
- Dispositivos emparejados: teléfono (calendario, contactos, ubicación, salud, alarmas con permiso), gafas y otros.
- Extensión de Chrome: el agente trabaja en el navegador real del usuario cuando la tarea lo requiere.

Todas las superficies hablan con el mismo agente y la misma memoria; cambia el canal, no la identidad.

---

## 14. Lecciones para una plataforma propia

1. **El arnés es el producto.** Modelo intercambiable; contexto, herramientas, memoria y gobierno son el diferenciador y el costo operativo real.
2. **API primero, navegador como excepción.** Cada integración por API es barata y estable; navegar interfaces es el último recurso.
3. **Skills como conocimiento versionado.** Procedimientos en archivos revisables (YAML + Markdown) que se cargan bajo demanda: baratos en tokens, auditables, mejorables con el uso.
4. **Caché y compactación deciden el costo.** Diseñar el contexto con prefijo estable y resumir agresivamente vale más que negociar el precio por token.
5. **Aprobaciones en la zona roja.** El agente propone; una persona autoriza lo irreversible. Sin excepciones por conveniencia.
6. **Delegación con contexto aislado.** Sub-agentes para lo largo y paralelo; el contexto principal se mantiene limpio y barato.
7. **Memoria en capas.** Curada e inyectada lo esencial; buscable bajo demanda el resto; nunca credenciales.
8. **Verificar antes de afirmar.** El estado real (Enviados, página, archivo) manda sobre el reporte de cualquier componente.

# Qué hace cada archivo del arnés de Muse

**Fecha:** 12 de diciembre de 2026
Descripción funcional de los archivos y carpetas del home del agente, el workspace y la memoria. Sin código: solo qué guarda cada pieza, quién la escribe y para qué se usa.

---

## 1. Archivos raíz del home (`~`)

Estos son el contrato de identidad y memoria. Varios se inyectan en el contexto de cada conversación.

| Archivo | Qué hace | Quién lo escribe |
|---|---|---|
| `SOUL.md` | Persona y tono del agente: cómo se comporta, qué evita, su carácter. Es "su alma" editable | Agente (con aviso al usuario) y usuario |
| `IDENTITY.md` | Nombre del agente, carácter, vibra y emoji firma | Usuario al elegir; agente al actualizar |
| `USER.md` | Quién es el usuario: nombre, cómo llamarlo, zona horaria, ubicación, contexto | Agente conforme aprende; usuario puede editar |
| `MEMORY.md` | Memoria curada de largo plazo: hechos, preferencias, decisiones, compromisos, reglas permanentes | Agente en el momento de aprender; consolidación de fondo |
| `AGENTS.md` | Manual operativo del workspace: convenciones y lecciones de trabajo acumuladas | Agente |
| `TOOLS.md` | Notas locales de herramientas: dispositivos, atajos, peculiaridades del entorno | Agente |
| `PROACTIVE_PREFERENCES.md` | Contrato de proactividad: qué avisar sin pedirlo, qué nunca, horarios, pausas, frecuencia máxima | Agente a partir de lo que el usuario expresa |
| `HEARTBEAT.md` | Estado de latido y chequeos periódicos del agente | Runtime |
| `runtime.lock` | Candado que indica que el runtime está activo; evita dos instancias a la vez | Runtime |

## 2. Carpetas del home

| Carpeta | Qué contiene |
|---|---|
| `agents/` | Una subcarpeta por agente/sub-agente que ha corrido, con su estado y registros. Es el historial de delegación |
| `assets/` | Recursos de la interfaz: artefactos, avatar, ideas, tour de bienvenida |
| `config/` | Configuración del agente: `home.yaml` (hogar), `skills.yaml` (skills preferidas), `recent-skills.json`, estado del workspace y hashes de vigilancia de archivos |
| `data/` | Datos operativos temporales, p. ej. imágenes preparadas |
| `docs/` | Documentación de producto en Markdown (solo lectura): navegador, conectores, memoria, privacidad, dispositivos, feed, metas, voz, etc. El agente la lee antes de responder sobre capacidades |
| `dreams/` | Síntesis nocturna de alineación: un archivo por noche con cómo se relacionan agente y usuario, fricciones y calibración de tono. Alimenta el comportamiento futuro |
| `hooks/` | Ganchos por eventos: `definitions/` (qué vigilar), `scripts/` (cómo detectarlo), `state/` y `logs/` (estado y bitácora), `runtime/` y `archive/` |
| `memory/` | Memoria profunda (sección 4) |
| `subscriptions/` | Estado de suscripciones internas: feed de actividad, sincronización de dispositivos, acciones de espacios |
| `user/` | Preferencias del usuario en JSON, p. ej. voz elegida y su ciclo de vida |
| `workspace/` | Todo el trabajo (sección 3) |
| `.ssh/` | Llaves SSH propias del agente con permisos privados, para conexiones autorizadas a dispositivos externos |
| `.bun/`, `.cache/`, `.config/`, `.local/` | Entorno de ejecución JS y cachés/configuración estándar de Linux |
| `.pki/` | Material de certificados del sistema |
| `.stagged-uploads/` | Subidas de archivos en tránsito |
| `.hatch-db-change-signals/` | Señales de cambio de la base interna para sincronizar estado |

## 3. Workspace (`~/workspace`)

Donde vive el trabajo. Regla general: una carpeta por proyecto, y dentro de cada meta separación entre lo visible y lo interno.

| Carpeta | Qué contiene |
|---|---|
| Carpetas de proyecto (`afiliados/`, `anieducando/`, `negocios-web/`, `bodesa/`, etc.) | Documentos, datos y registros de cada proyecto del usuario |
| `goals/<meta>/GOAL.md` | Notas del agente sobre la meta: estado, decisiones, qué sigue. No es documento para el usuario |
| `goals/<meta>/files/` | Documentos de la meta visibles para el usuario |
| `goals/<meta>/hidden_files/` | Contabilidad interna de la meta: logs de chequeos, listas de ya-vistos, snapshots. El usuario no lo ve |
| `your_files/` | Entregables generales para el usuario: documentos, PDF, propuestas |
| `custom-skills/` | Skills personalizadas creadas con el uso (playbook + metadatos + scripts) |
| `custom-connectors/` | Conectores propios y enmiendas locales a conectores de plataforma |
| `cron.d/` | Tareas programadas proyectadas a archivos por cadencia (`minutely/`, `hourly/`, `daily/`, `weekly/`, `runonce/`, `_archive/`, `_invalid/`). Se administran con herramientas, no editando archivos |
| `scheduler/` | Estado interno del programador de tareas |
| `proactivity/` | Estado del pipeline proactivo: ediciones preparadas, ítems y decisiones de envío |
| `self_improvement/` | Trabajos de auto-mejora: migraciones, objetivos en estudio, relaciones, staging |
| `spaces/` | Páginas y apps construidas para el usuario (con su base de datos propia) |
| `feed/` | Estado del feed editorial: prompt, unidades publicadas |
| `objectives/` | Estudio continuo de las metas del usuario |
| `email/` | Estado del buzón propio del agente (Muse Mail) |
| `browser_downloads/`, `browser_products/` | Descargas del navegador y productos capturados al navegar |
| `imagine_media/`, `avatars/`, `voices/`, `profile-images/` | Medios generados, avatares, voces y fotos de perfil de referencia |
| `user/` | Archivos que el usuario entregó para guardar, incluida su biblioteca de medios |
| `system/` | Copia del prompt del sistema de la sesión principal |
| `onboarding_tour/` | Material del tour de bienvenida |
| `file-versions/` | Versiones anteriores de archivos editados |
| `memory/` | Memoria de trabajo del workspace: intentos de reconciliación y notas operativas |

## 4. Memoria profunda (`~/memory`)

| Pieza | Qué hace |
|---|---|
| `AAAA-MM-DD.md` (uno por día) | Nota diaria: lo aprendido y hecho ese día. Materia prima de la consolidación |
| `people/INDEX.md` + páginas | Una página por persona importante: quién es, relación con el usuario, dinámica actual. El índice ordena por cercanía |
| `groups/INDEX.md` + páginas | Igual para grupos y comunidades: empresa, grupos de Facebook, intercambios |
| `products/`, `shopping/` | Productos recordados y listas de compras guardadas |
| `bank/`, `index/` | Banco e índice de memoria gestionados por el runtime: búsqueda semántica y procedencia de cada recuerdo. El agente los lee, no los edita a mano |

## 5. Fuera del home (plataforma, solo lectura)

| Ruta | Qué es |
|---|---|
| `/opt/muse/skills/` | Las 57 skills de plataforma; se reemplazan con cada despliegue |
| `/opt/hatch/connectors/` | Documentación de los 345 conectores de plataforma |
| `/opt/hatch/bin/` | 389 binarios: CLI de conectores y herramientas del runtime |
| `~/docs/` | Documentación de producto que el agente consulta |

Todo lo que está fuera del home es efímero: desaparece si la VM se reemplaza. Por eso el trabajo durable vive siempre en `~` y `~/workspace`.

## 6. El patrón de diseño detrás

1. **Estado legible por humanos:** identidad, memoria y preferencias en Markdown editable, no en una base opaca.
2. **Visible vs interno separados:** entregables por un lado, contabilidad del agente por otro.
3. **Un archivo, una responsabilidad:** persona, usuario, memoria y proactividad no se mezclan.
4. **Lo efímero fuera, lo durable dentro:** la plataforma se reemplaza; el home persiste.
5. **Procedencia:** cada recuerdo puede rastrearse a su origen y a qué reemplazó.

# Plan por capas para acercar el prototipo a Muse

Decisión de Hector (12 dic 2026): construir todo primero, probar con mock,
y la API key del modelo real se prueba al último.

## Capa 1 — Conectores reales (correo, calendario, GitHub)
- Módulo de conectores con registro diferido, igual que las herramientas.
- Correo: IMAP/SMTP genérico (host, puerto, usuario, clave por variables de
  entorno) + lector de Gmail por API con token OAuth guardado en la bóveda.
- Calendario: CalDAV genérico y Google Calendar por API.
- GitHub: API REST con token (repos, issues, PRs, commits, push de archivos).
- Cada conector: estado de conexión, operaciones de lectura libres y de
  escritura tras la compuerta de aprobación. Probado con servidores mock.

## Capa 2 — Navegador con sesión
- Cliente CDP (Chrome DevTools Protocol) sobre WebSocket, sin dependencias:
  abrir pestañas, navegar, leer DOM accesible, clic, escribir, captura.
- Perfil persistente con cookies para sesiones iniciadas.
- Detección de CAPTCHA/bloqueo: pausa y pide ayuda al usuario, nunca evade.
- Herramientas de navegador tras aprobación para acciones que envían datos.

## Capa 3 — Memoria automática
- Consolidación nocturna: resumen del día a notas, promoción a MEMORY.md,
  detección de contradicciones con registro de qué reemplazó a qué.
- Mapa de personas y grupos (home/memory/people, groups) con índice.
- Búsqueda semántica local con embeddings opcionales por API; sin API,
  TF-IDF local. Recall con citas a la fuente.

## Capa 4 — Seguridad y permisos finos
- Bóveda de credenciales cifrada en disco (AES-GCM, clave maestra por
  entorno o frase de paso); las claves nunca entran al contexto del modelo.
- Permisos por acción, destino y monto, con alcances (una vez, sesión,
  permanente) y registro de auditoría.
- Defensa anti-inyección: todo contenido externo etiquetado, instrucciones
  en páginas/correos nunca se ejecutan sin aprobación del usuario.
- Lista de destinos permitidos por tarea; redacción de secretos en salidas.

## Capa 5 — Infraestructura persistente
- Supervisor propio: el agente se reinicia solo, trabajos en segundo plano
  sobreviven reinicios (estado en disco, reanudación).
- Notificaciones: webhook configurable + correo; ventana horaria respetada.
- Copias de seguridad del home con rotación.
- Empaquetado: binario único con `bun build --compile`, servicio systemd
  de ejemplo y guía de despliegue en mini PC / VPS.

## Capa 6 — Pulido de producto
- Widgets en el chat web (tarjetas, opciones tocables, listas, mapas
  enlazados), reacciones, notas de voz (TTS/STT por API opcional).
- Metas y seguimiento con panel en la interfaz.
- Feed personal programado con el prompt del usuario.

## Cierre — Modelo real
- Conectar la API key de Hector (Kimi/DeepSeek/Claude) por formulario
  seguro, prueba de humo completa de todas las capas con modelo real,
  ajuste de prompts según resultados y push final a GitHub.

## Rondas de endurecimiento A–F — COMPLETADAS (12 dic 2026)

A robustez (idempotencia, presupuesto, log estructurado, caos), B conectores
(OAuth+PKCE, MIME, Drive/Docs, Telegram, Meta Graph, Lugares, 429/backoff),
C navegador (pestañas, iframes, esperas, descargas/subidas, toma de control),
D memoria (embeddings locales, olvido, `bun run eval` 14 casos dorados),
E seguridad (herencia de permisos, home cifrado con rotación, adversarial),
F producto (PWA+Web Push VAPID/aes128gcm, voz opcional, multiusuario).
Todo probado con mocks; la API key del modelo real sigue siendo el cierre.

// Ruteo de ejecución: API primero, navegador al final.
//
// Orden de preferencia y por qué:
//   1. local      — datos propios (archivos, memoria, terminal): costo mínimo.
//   2. connector  — API del servicio: datos limpios, pocos tokens, estable.
//   3. web_read   — búsqueda/lectura pública (web_search, web_fetch).
//   4. subagent   — trabajo largo o paralelo: aisla el gasto de contexto.
//   5. browser    — último recurso: lento, frágil ante rediseños, quema
//                   tokens interpretando la página. Solo cuando no hay API
//                   y la tarea exige clics, formularios o sesión iniciada.
//
// Punto de extensión: cuando exista navegador real, se registra como
// namespace "browser" diferido y chooseRoute() ya lo contempla; ninguna
// otra pieza necesita cambiar.
export type Route = "local" | "connector" | "web_read" | "subagent" | "browser";

export interface TaskHints {
  worksOnOwnData?: boolean;
  hasConnector?: boolean;
  onlyNeedsPublicInfo?: boolean;
  longOrParallel?: boolean;
  needsInteraction?: boolean; // clics, formularios, sesión en un sitio
}

export function chooseRoute(task: TaskHints): Route {
  if (task.worksOnOwnData) return "local";
  if (task.hasConnector) return "connector";
  if (task.onlyNeedsPublicInfo) return "web_read";
  if (task.longOrParallel) return "subagent";
  if (task.needsInteraction) return "browser";
  return "web_read";
}

export const ROUTING_GUIDANCE = `Ruteo: resuelve por la vía más barata que funcione.
1) Datos propios: herramientas locales. 2) Servicio con API/conector: úsalo.
3) Información pública: carga el namespace "web" (web_search/web_fetch).
4) Trabajo largo o paralelo: delega con la herramienta delegate.
5) Navegador en vivo: último recurso, aún no disponible; si una tarea lo
exige, dilo y ofrece la alternativa por API o lectura web.`;

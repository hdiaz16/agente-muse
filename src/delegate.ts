import type { Provider } from "./provider.ts";
import type { Namespace } from "./tools.ts";
import type { Agent, Approver } from "./loop.ts";
import { buildRegistry, type RegistryDeps } from "./registry.ts";

// Delegación: sub-agente con contexto aislado y asignación autocontenida.
// No ve la conversación ni la memoria del padre; devuelve su resultado como
// handoff al terminar, sin bloquear el turno principal. Profundidad máx. 2:
// el namespace ni siquiera se registra en agentes de profundidad 2.
export interface DelegateDeps {
  depth: number;
  parent: () => Agent;
  providerFactory: () => Provider;
  approve: Approver;
  registryDeps?: RegistryDeps;
}

export function delegateNamespace(deps: DelegateDeps): Namespace {
  return {
    name: "delegate",
    description: "Delegar trabajo a un sub-agente con contexto aislado",
    tools: [
      {
        name: "delegate",
        description:
          "Delega una asignación autocontenida a un sub-agente en fondo. " +
          "Incluye todo el contexto necesario: el sub-agente no ve esta conversación. " +
          "El resultado llega como handoff en un turno posterior.",
        parameters: {
          type: "object",
          properties: { assignment: { type: "string" } },
          required: ["assignment"],
        },
        run: async ({ assignment }) => {
          const parent = deps.parent();
          const { Agent } = await import("./loop.ts");
          const child = new Agent(
            deps.providerFactory(),
            buildRegistry({
              ...deps.registryDeps,
              delegate: {
                ...deps,
                depth: deps.depth + 1,
                parent: () => child,
              },
            }),
            deps.approve,
            { depth: deps.depth + 1 },
          );
          parent.pendingDelegates++;
          child
            .turn(assignment)
            .then(result =>
              parent.enqueueHandoff(`[Sub-agente] Asignación: ${assignment}\nResultado: ${result}`),
            )
            .catch(e =>
              parent.enqueueHandoff(`[Sub-agente] Asignación: ${assignment}\nERROR: ${e.message}`),
            )
            .finally(() => parent.pendingDelegates--);
          return "Delegado en fondo; el resultado llegará como handoff.";
        },
      },
    ],
  };
}

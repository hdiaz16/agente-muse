import type { Provider } from "./provider.ts";
import type { Namespace } from "./tools.ts";
import type { Agent, Approver } from "./loop.ts";
import { buildRegistry, type RegistryDeps } from "./registry.ts";
import {
  destinationOf,
  amountOf,
  type PermissionEngine,
  type PermissionRuleInput,
} from "./security/permissions.ts";

// Delegación: sub-agente con contexto aislado y asignación autocontenida.
// No ve la conversación ni la memoria del padre; devuelve su resultado como
// handoff al terminar, sin bloquear el turno principal. Profundidad máx. 2:
// el namespace ni siquiera se registra en agentes de profundidad 2.
//
// Ronda E — herencia de permisos: si se inyecta `permissionEngine` (el del
// padre), el hijo corre con un motor derivado por intersección de alcances
// (ver PermissionEngine.deriveChild): nunca auto-permite más que el padre,
// y una acción consecuencial fuera de su techo se deniega y se audita SIN
// consultar al aprobador (preguntar sería la vía de escalada). Para que un
// sub-agente pueda hacer algo consecuencial, el padre debe tener ya una
// regla vigente que lo cubra (o pedir un subconjunto con requestedScope).
// Sin motor inyectado el comportamiento es el de siempre (compatibilidad):
// motor compartido y aprobación del usuario.
export interface DelegateDeps {
  depth: number;
  parent: () => Agent;
  providerFactory: () => Provider;
  approve: Approver;
  registryDeps?: RegistryDeps;
  permissionEngine?: PermissionEngine; // motor del padre; activa la herencia
  requestedScope?: PermissionRuleInput[]; // subconjunto pedido para el hijo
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

          // Herencia: motor hijo = intersección; aprobador con compuerta
          // anti-escalada. El nieto deriva del hijo, no del abuelo.
          let childEngine: PermissionEngine | undefined;
          let approve = deps.approve;
          if (deps.permissionEngine) {
            childEngine = await deps.permissionEngine.deriveChild(
              deps.requestedScope,
              `sub-agente-profundidad-${deps.depth + 1}`,
            );
            const engine = childEngine;
            approve = async call => {
              const destination = destinationOf(call.args);
              const amount = amountOf(call.args);
              if (engine.decide(call.name, destination, amount) === "deny") {
                await engine
                  .audit({
                    action: "permission_escalation",
                    destination,
                    amount,
                    decision: "deny",
                    detail: `${engine.label} intentó ${call.name} fuera de su techo heredado; denegado sin preguntar`,
                  })
                  .catch(() => {});
                return false;
              }
              return deps.approve(call);
            };
          }

          const child = new Agent(
            deps.providerFactory(),
            buildRegistry({
              ...deps.registryDeps,
              delegate: {
                ...deps,
                depth: deps.depth + 1,
                parent: () => child,
                permissionEngine: childEngine ?? deps.permissionEngine,
                requestedScope: undefined, // el nieto hereda del hijo
              },
            }),
            approve,
            { depth: deps.depth + 1, permissionEngine: childEngine },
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

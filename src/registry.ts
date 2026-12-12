import { ToolRegistry, coreNamespace } from "./tools.ts";
import { webNamespace, type FetchFn } from "./web.ts";
import { filesNamespace } from "./files.ts";
import { memoryNamespace } from "./memory.ts";
import { scheduleNamespace, type Scheduler } from "./scheduler.ts";
import { hooksNamespace, type HookWatcher } from "./hooks.ts";
import { delegateNamespace, type DelegateDeps } from "./delegate.ts";
import { connectorsNamespace } from "./connectors/index.ts";
import { browserNamespace, CdpBrowser } from "./browser.ts";
import { memoryAutoNamespace } from "./memory-auto.ts";
import { securityNamespace } from "./security/permissions.ts";
import { infraNamespace, JobLedger } from "./infra.ts";
import { productNamespace, GoalStore } from "./product.ts";
import { robustezNamespace } from "./robustez.ts";
import { vault } from "./security/vault.ts";
import type { Provider } from "./provider.ts";

// Ensamblado único de namespaces. Las dependencias se inyectan aquí
// para poder probar todo con mocks.
export interface RegistryDeps {
  fetchFn?: FetchFn;
  scheduler?: Scheduler;
  hooks?: HookWatcher;
  delegate?: DelegateDeps;
  provider?: Provider; // consolidación de memoria y feed (capas 3 y 6)
  browser?: CdpBrowser;
  ledger?: JobLedger;
  goals?: GoalStore;
}

export function buildRegistry(deps: RegistryDeps = {}): ToolRegistry {
  const r = new ToolRegistry();
  r.register(coreNamespace());
  r.register(webNamespace(deps.fetchFn));
  r.register(filesNamespace());
  r.register(memoryNamespace());
  // Capas 1-6 (carga diferida: solo pagan tokens cuando se cargan).
  r.register(connectorsNamespace({ fetchFn: deps.fetchFn, vault }));
  r.register(robustezNamespace());
  r.register(browserNamespace(deps.browser));
  r.register(memoryAutoNamespace(deps.provider));
  r.register(securityNamespace());
  r.register(infraNamespace(deps.ledger));
  r.register(productNamespace(deps.goals, deps.provider));
  if (deps.scheduler) r.register(scheduleNamespace(deps.scheduler));
  if (deps.hooks) r.register(hooksNamespace(deps.hooks));
  if (deps.delegate && deps.delegate.depth < 2) {
    r.register(delegateNamespace(deps.delegate));
  }
  return r;
}

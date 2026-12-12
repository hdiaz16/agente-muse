import { ToolRegistry, coreNamespace } from "./tools.ts";
import { webNamespace, type FetchFn } from "./web.ts";
import { filesNamespace } from "./files.ts";
import { memoryNamespace } from "./memory.ts";
import { scheduleNamespace, type Scheduler } from "./scheduler.ts";
import { hooksNamespace, type HookWatcher } from "./hooks.ts";
import { delegateNamespace, type DelegateDeps } from "./delegate.ts";

// Ensamblado único de namespaces. Las dependencias se inyectan aquí
// para poder probar todo con mocks.
export interface RegistryDeps {
  fetchFn?: FetchFn;
  scheduler?: Scheduler;
  hooks?: HookWatcher;
  delegate?: DelegateDeps;
}

export function buildRegistry(deps: RegistryDeps = {}): ToolRegistry {
  const r = new ToolRegistry();
  r.register(coreNamespace());
  r.register(webNamespace(deps.fetchFn));
  r.register(filesNamespace());
  r.register(memoryNamespace());
  if (deps.scheduler) r.register(scheduleNamespace(deps.scheduler));
  if (deps.hooks) r.register(hooksNamespace(deps.hooks));
  if (deps.delegate && deps.delegate.depth < 2) {
    r.register(delegateNamespace(deps.delegate));
  }
  return r;
}

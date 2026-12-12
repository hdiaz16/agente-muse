// Límites por API (ronda B): envoltorio fetch con manejo de 429 /
// Retry-After, espera exponencial con jitter y reanudación sin duplicar
// escrituras (combinado con idempotencia de la ronda A).
//
// Semántica: ante 429 (y 503 si se pide) se espera lo que diga
// Retry-After (segundos o fecha HTTP) o el backoff, y se reintenta.
// Si se agotan los intentos se devuelve la última respuesta tal cual,
// para que el conector lance su error habitual con el cuerpo.
// Errores de red (fetch lanza) también se reintentan; al agotarse se
// relanza el último error. Ojo: reintentar una escritura tras un error
// de red puede duplicarla si el servidor sí la procesó; para eso está
// idempotentFetch con clave.
import type { FetchFn } from "../web.ts";
import { backoffMs, defaultSleep, type IdempotencyStore } from "../robustez.ts";

export interface RateLimitOptions {
  maxRetries?: number; // reintentos tras el primer intento (defecto 4)
  baseMs?: number;
  maxMs?: number;
  retryStatuses?: number[]; // defecto [429, 503]
  retryNetworkErrors?: boolean; // defecto true
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
  onRetry?: (info: { attempt: number; waitMs: number; status?: number; error?: unknown }) => void;
}

// Retry-After: segundos o fecha HTTP. Devuelve ms o undefined.
export function parseRetryAfter(header: string | null, nowMs = Date.now()): number | undefined {
  if (!header) return undefined;
  const secs = Number(header.trim());
  if (Number.isFinite(secs) && secs >= 0) return Math.round(secs * 1000);
  const date = Date.parse(header);
  if (!Number.isNaN(date)) return Math.max(0, date - nowMs);
  return undefined;
}

export function rateLimitedFetch(fetchFn: FetchFn = fetch, opts: RateLimitOptions = {}): FetchFn {
  const maxRetries = opts.maxRetries ?? 4;
  const baseMs = opts.baseMs ?? 500;
  const maxMs = opts.maxMs ?? 60_000;
  const retryStatuses = opts.retryStatuses ?? [429, 503];
  const sleep = opts.sleep ?? defaultSleep;
  const now = opts.now ?? Date.now;

  const wrapped = async (input: any, init?: RequestInit): Promise<Response> => {
    let lastErr: unknown;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      let res: Response;
      try {
        res = await fetchFn(input, init);
      } catch (err) {
        lastErr = err;
        if (opts.retryNetworkErrors === false || attempt === maxRetries) throw err;
        const waitMs = backoffMs(attempt, baseMs, maxMs, opts.random);
        opts.onRetry?.({ attempt, waitMs, error: err });
        await sleep(waitMs);
        continue;
      }
      if (!retryStatuses.includes(res.status) || attempt === maxRetries) return res;
      let retryAfter = parseRetryAfter(res.headers.get("retry-after"), now());
      if (retryAfter === undefined && res.status === 429) {
        // Algunas APIs (Telegram) mandan retry_after en el cuerpo JSON.
        const body = await res.clone().text().catch(() => "");
        try {
          const secs = JSON.parse(body)?.parameters?.retry_after ?? JSON.parse(body)?.retry_after;
          if (Number.isFinite(Number(secs))) retryAfter = Number(secs) * 1000;
        } catch {}
      }
      const waitMs = Math.min(maxMs, retryAfter ?? backoffMs(attempt, baseMs, maxMs, opts.random));
      opts.onRetry?.({ attempt, waitMs, status: res.status });
      await res.text().catch(() => {}); // liberar la conexión antes de reintentar
      await sleep(waitMs);
    }
    throw lastErr; // inalcanzable en la práctica
  };
  return wrapped as FetchFn;
}

// Escritura HTTP idempotente: con la misma clave no se repite la petición,
// ni tras reinicio; se devuelve el {status, body} guardado. Sin clave se
// comporta como rateLimitedFetch normal.
export async function idempotentFetch(
  store: IdempotencyStore,
  key: string | undefined,
  fetchFn: FetchFn,
  url: string,
  init: RequestInit = {},
  opts: RateLimitOptions = {},
): Promise<{ status: number; body: string; replayed: boolean }> {
  const doFetch = async () => {
    const res = await rateLimitedFetch(fetchFn, opts)(url, init);
    return { status: res.status, body: await res.text() };
  };
  if (!key) return { ...(await doFetch()), replayed: false };
  let replayed = true;
  const result = await store.execute(
    key,
    async () => {
      replayed = false;
      return doFetch();
    },
    { action: `http ${init.method ?? "GET"} ${url.split("?")[0]}` },
  );
  return { ...result, replayed };
}

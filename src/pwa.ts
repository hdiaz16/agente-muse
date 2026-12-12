// PWA instalable + Web Push (ronda F), sin dependencias:
//  - Activos en public/ (manifest, service worker, iconos PNG/SVG).
//  - VAPID: par EC P-256 generado localmente con WebCrypto, guardado en
//    home/vapid.json (0600; la clave privada nunca sale del servidor),
//    JWT ES256 firmado con WebCrypto.
//  - Payload cifrado aes128gcm completo (RFC 8291 + RFC 8188): ECDH
//    efímero, HKDF con el auth secret de la suscripción, AES-128-GCM.
//    No hay degradación: el cifrado es real y se prueba descifrando del
//    lado receptor con un endpoint push mock.
//  - Suscripciones persistentes en home/push-subscriptions.json.
// Rutas listas para montar en server.ts con handlePwaRoutes(req).
import { readFile, writeFile, mkdir, chmod } from "node:fs/promises";
import { dirname, join } from "node:path";
import { HOME } from "./tools.ts";
import { registerSecretValue } from "./security/redact.ts";

const PUBLIC_DIR = join(import.meta.dir, "..", "public");
const subtle = crypto.subtle;

// --- base64url --------------------------------------------------------------
export function b64uEncode(data: Uint8Array | Buffer): string {
  return Buffer.from(data).toString("base64url");
}
export function b64uDecode(text: string): Buffer {
  return Buffer.from(text, "base64url");
}

// --- VAPID ------------------------------------------------------------------
export interface VapidKeys {
  publicJwk: JsonWebKey;
  privateJwk: JsonWebKey;
  createdAt: string;
}

export async function loadOrCreateVapid(homeDir: string = HOME): Promise<VapidKeys> {
  const file = join(homeDir, "vapid.json");
  const raw = await readFile(file, "utf8").catch(() => null);
  if (raw) {
    const keys = JSON.parse(raw) as VapidKeys;
    registerSecretValue(keys.privateJwk.d);
    return keys;
  }
  const pair = await subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const keys: VapidKeys = {
    publicJwk: await subtle.exportKey("jwk", pair.publicKey),
    privateJwk: await subtle.exportKey("jwk", pair.privateKey),
    createdAt: new Date().toISOString(),
  };
  registerSecretValue(keys.privateJwk.d);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(keys, null, 2), { mode: 0o600 });
  await chmod(file, 0o600).catch(() => {});
  return keys;
}

// Clave pública VAPID como la espera el navegador: punto sin comprimir
// (0x04 || X || Y) en base64url, para applicationServerKey.
export function vapidPublicKeyBase64Url(keys: VapidKeys): string {
  const x = b64uDecode(keys.publicJwk.x!);
  const y = b64uDecode(keys.publicJwk.y!);
  return b64uEncode(Buffer.concat([Buffer.from([0x04]), x, y]));
}

export async function vapidJwt(
  keys: VapidKeys,
  endpoint: string,
  subject = process.env.AGENT_VAPID_SUBJECT ?? "mailto:agente@localhost",
): Promise<string> {
  const aud = new URL(endpoint).origin;
  const header = b64uEncode(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64uEncode(
    Buffer.from(
      JSON.stringify({
        aud,
        exp: Math.floor(Date.now() / 1000) + 12 * 3600,
        sub: subject,
      }),
    ),
  );
  const signingInput = `${header}.${claims}`;
  const privateKey = await subtle.importKey(
    "jwk",
    keys.privateJwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  // WebCrypto ECDSA devuelve la firma cruda r||s: justo el formato JWS.
  const signature = await subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    privateKey,
    Buffer.from(signingInput),
  );
  return `${signingInput}.${b64uEncode(new Uint8Array(signature))}`;
}

// --- Suscripciones ------------------------------------------------------------
export interface PushSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  userId?: string;
  createdAt?: string;
}

export function validateSubscription(sub: any): PushSubscription {
  if (!sub || typeof sub.endpoint !== "string") {
    throw new Error("Suscripción sin endpoint");
  }
  const url = new URL(sub.endpoint); // lanza si no es URL
  const isLocal =
    url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(isLocal && url.protocol === "http:")) {
    throw new Error("El endpoint push debe ser https (http solo en localhost)");
  }
  const p256dh = b64uDecode(sub.keys?.p256dh ?? "");
  const auth = b64uDecode(sub.keys?.auth ?? "");
  if (p256dh.length !== 65 || p256dh[0] !== 0x04) {
    throw new Error("keys.p256dh debe ser el punto P-256 sin comprimir (65 bytes)");
  }
  if (auth.length < 16) throw new Error("keys.auth debe tener al menos 16 bytes");
  return {
    endpoint: sub.endpoint,
    keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
    userId: typeof sub.userId === "string" ? sub.userId : undefined,
  };
}

export class PushSubscriptionStore {
  constructor(private file = join(HOME, "push-subscriptions.json")) {}

  async list(): Promise<PushSubscription[]> {
    const raw = await readFile(this.file, "utf8").catch(() => '{"subscriptions":[]}');
    return JSON.parse(raw).subscriptions ?? [];
  }
  private async save(subs: PushSubscription[]): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    await writeFile(this.file, JSON.stringify({ subscriptions: subs }, null, 2), {
      mode: 0o600,
    });
    await chmod(this.file, 0o600).catch(() => {});
  }
  async add(sub: PushSubscription): Promise<PushSubscription> {
    const valid = validateSubscription(sub);
    const subs = (await this.list()).filter(s => s.endpoint !== valid.endpoint);
    const stored = { ...valid, createdAt: new Date().toISOString() };
    subs.push(stored);
    await this.save(subs);
    return stored;
  }
  async remove(endpoint: string): Promise<boolean> {
    const subs = await this.list();
    const kept = subs.filter(s => s.endpoint !== endpoint);
    if (kept.length !== subs.length) await this.save(kept);
    return kept.length !== subs.length;
  }
}

// --- Cifrado de payload aes128gcm (RFC 8291) ----------------------------------
async function hkdf(
  ikm: Uint8Array,
  salt: Uint8Array,
  info: Uint8Array,
  length: number,
): Promise<Uint8Array> {
  const key = await subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  const bits = await subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt, info },
    key,
    length * 8,
  );
  return new Uint8Array(bits);
}

const te = new TextEncoder();

async function derivePushKeys(
  ecdhSecret: Uint8Array,
  authSecret: Uint8Array,
  uaPublic: Uint8Array,
  asPublic: Uint8Array,
  salt: Uint8Array,
): Promise<{ cek: Uint8Array; nonce: Uint8Array }> {
  const keyInfo = Buffer.concat([
    te.encode("WebPush: info\0"),
    uaPublic,
    asPublic,
  ]);
  const ikm = await hkdf(ecdhSecret, authSecret, keyInfo, 32);
  const cek = await hkdf(ikm, salt, te.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(ikm, salt, te.encode("Content-Encoding: nonce\0"), 12);
  return { cek, nonce };
}

export async function encryptPushPayload(
  sub: PushSubscription,
  plaintext: string,
): Promise<Buffer> {
  // Un solo registro aes128gcm (rs=4096): payloads de notificación, no datos.
  if (Buffer.byteLength(plaintext, "utf8") > 3800) {
    throw new Error("Payload push demasiado grande (máx ~3.8 KB en un registro)");
  }
  const uaPublic = b64uDecode(sub.keys.p256dh);
  const authSecret = b64uDecode(sub.keys.auth);
  const ephemeral = await subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  );
  const asPublic = new Uint8Array(
    await subtle.exportKey("raw", ephemeral.publicKey),
  );
  const uaKey = await subtle.importKey(
    "raw",
    uaPublic,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const ecdhSecret = new Uint8Array(
    await subtle.deriveBits(
      { name: "ECDH", public: uaKey },
      ephemeral.privateKey,
      256,
    ),
  );
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const { cek, nonce } = await derivePushKeys(
    ecdhSecret,
    authSecret,
    uaPublic,
    asPublic,
    salt,
  );
  const aesKey = await subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  // Un solo registro: texto || 0x02 (delimitador de último registro).
  const padded = Buffer.concat([Buffer.from(plaintext, "utf8"), Buffer.from([0x02])]);
  const ciphertext = new Uint8Array(
    await subtle.encrypt({ name: "AES-GCM", iv: nonce }, aesKey, padded),
  );
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096);
  return Buffer.concat([
    Buffer.from(salt),
    rs,
    Buffer.from([asPublic.length]),
    Buffer.from(asPublic),
    Buffer.from(ciphertext),
  ]);
}

// Lado receptor (lo que hace el navegador): exportado para pruebas y
// depuración; valida que nuestro cifrado es descifrable según la RFC.
export async function decryptPushPayload(
  body: Buffer,
  receiverPrivateJwk: JsonWebKey,
  authSecretBase64Url: string,
): Promise<string> {
  const salt = body.subarray(0, 16);
  const idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen);
  const ciphertext = body.subarray(21 + idlen);
  const receiverPrivate = await subtle.importKey(
    "jwk",
    receiverPrivateJwk,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"],
  );
  const receiverPublic = Buffer.concat([
    Buffer.from([0x04]),
    b64uDecode(receiverPrivateJwk.x!),
    b64uDecode(receiverPrivateJwk.y!),
  ]);
  const asKey = await subtle.importKey(
    "raw",
    asPublic,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const ecdhSecret = new Uint8Array(
    await subtle.deriveBits({ name: "ECDH", public: asKey }, receiverPrivate, 256),
  );
  const { cek, nonce } = await derivePushKeys(
    ecdhSecret,
    b64uDecode(authSecretBase64Url),
    receiverPublic,
    asPublic,
    salt,
  );
  const aesKey = await subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
  const padded = Buffer.from(
    await subtle.decrypt({ name: "AES-GCM", iv: nonce }, aesKey, ciphertext),
  );
  let end = padded.length;
  while (end > 0 && padded[end - 1] === 0x00) end--;
  if (padded[end - 1] !== 0x02) throw new Error("Delimitador de padding inválido");
  return padded.subarray(0, end - 1).toString("utf8");
}

// --- Envío ---------------------------------------------------------------------
export interface SendPushResult {
  ok: boolean;
  status: number;
  gone: boolean; // 404/410: la suscripción ya no existe, hay que borrarla
}

export async function sendPush(
  sub: PushSubscription,
  payload: string | object | undefined,
  opts: {
    vapid: VapidKeys;
    fetchFn?: typeof fetch;
    ttlSeconds?: number;
    urgency?: "very-low" | "low" | "normal" | "high";
    topic?: string;
    subject?: string;
  },
): Promise<SendPushResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const jwt = await vapidJwt(opts.vapid, sub.endpoint, opts.subject);
  const headers: Record<string, string> = {
    Authorization: `vapid t=${jwt}, k=${vapidPublicKeyBase64Url(opts.vapid)}`,
    TTL: String(opts.ttlSeconds ?? 24 * 3600),
  };
  if (opts.urgency) headers.Urgency = opts.urgency;
  if (opts.topic) headers.Topic = opts.topic;
  let body: Buffer | undefined;
  if (payload !== undefined) {
    const text = typeof payload === "string" ? payload : JSON.stringify(payload);
    body = await encryptPushPayload(sub, text);
    headers["Content-Encoding"] = "aes128gcm";
    headers["Content-Type"] = "application/octet-stream";
  }
  const res = await fetchFn(sub.endpoint, { method: "POST", headers, body });
  return {
    ok: res.status >= 200 && res.status < 300,
    status: res.status,
    gone: res.status === 404 || res.status === 410,
  };
}

// Envía a todas (o a las de un usuario) y poda las suscripciones muertas.
export async function sendPushToAll(
  store: PushSubscriptionStore,
  payload: string | object,
  opts: { vapid: VapidKeys; fetchFn?: typeof fetch; userId?: string },
): Promise<{ sent: number; failed: number; pruned: number }> {
  const subs = (await store.list()).filter(
    s => !opts.userId || s.userId === opts.userId,
  );
  let sent = 0;
  let failed = 0;
  let pruned = 0;
  for (const sub of subs) {
    try {
      const result = await sendPush(sub, payload, opts);
      if (result.ok) sent++;
      else {
        failed++;
        if (result.gone && (await store.remove(sub.endpoint))) pruned++;
      }
    } catch {
      failed++;
    }
  }
  return { sent, failed, pruned };
}

// --- Rutas listas para montar en server.ts -------------------------------------
// GET  /manifest.webmanifest        GET  /sw.js (Service-Worker-Allowed: /)
// GET  /icon-192.png /icon-512.png /icon-maskable-512.png
// GET  /apple-touch-icon.png        GET  /icon.svg
// GET  /api/push/vapid-public-key   -> { publicKey }
// POST /api/push/subscribe          { subscription, userId? }
// POST /api/push/unsubscribe        { endpoint }
// POST /api/push/test               { title?, body?, userId? } (proteger con auth al montar)
const STATIC: Record<string, string> = {
  "/manifest.webmanifest": "application/manifest+json",
  "/sw.js": "text/javascript; charset=utf-8",
  "/icon-192.png": "image/png",
  "/icon-512.png": "image/png",
  "/icon-maskable-512.png": "image/png",
  "/apple-touch-icon.png": "image/png",
  "/icon.svg": "image/svg+xml",
};

export const PWA_HEAD_SNIPPET = `<link rel="manifest" href="/manifest.webmanifest">
<meta name="theme-color" content="#111827">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="icon" href="/icon.svg" type="image/svg+xml">`;

export const PWA_REGISTER_SNIPPET = `<script>
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}
async function activarPush() {
  const reg = await navigator.serviceWorker.ready;
  const { publicKey } = await (await fetch("/api/push/vapid-public-key")).json();
  const key = Uint8Array.from(atob(publicKey.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  await fetch("/api/push/subscribe", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ subscription: sub }) });
  return sub;
}
</script>`;

export async function handlePwaRoutes(
  req: Request,
  opts: {
    homeDir?: string;
    publicDir?: string;
    store?: PushSubscriptionStore;
    fetchFn?: typeof fetch;
  } = {},
): Promise<Response | null> {
  const url = new URL(req.url);
  const homeDir = opts.homeDir ?? HOME;
  const store =
    opts.store ?? new PushSubscriptionStore(join(homeDir, "push-subscriptions.json"));

  if (req.method === "GET" && url.pathname in STATIC) {
    const name = url.pathname.slice(1);
    const data = await readFile(join(opts.publicDir ?? PUBLIC_DIR, name)).catch(
      () => null,
    );
    if (!data) return new Response("No encontrado", { status: 404 });
    const headers: Record<string, string> = { "Content-Type": STATIC[url.pathname] };
    if (url.pathname === "/sw.js") {
      headers["Service-Worker-Allowed"] = "/";
      headers["Cache-Control"] = "no-cache";
    }
    return new Response(data, { headers });
  }

  if (url.pathname === "/api/push/vapid-public-key" && req.method === "GET") {
    const vapid = await loadOrCreateVapid(homeDir);
    return Response.json({ publicKey: vapidPublicKeyBase64Url(vapid) });
  }

  if (url.pathname === "/api/push/subscribe" && req.method === "POST") {
    try {
      const body: any = await req.json();
      const sub = body.subscription ?? body;
      if (body.userId) sub.userId = body.userId;
      const stored = await store.add(sub);
      return Response.json({ ok: true, endpoint: stored.endpoint }, { status: 201 });
    } catch (e: any) {
      return Response.json({ ok: false, error: e.message }, { status: 400 });
    }
  }

  if (url.pathname === "/api/push/unsubscribe" && req.method === "POST") {
    const body: any = await req.json().catch(() => ({}));
    const removed = body.endpoint ? await store.remove(body.endpoint) : false;
    return Response.json({ ok: true, removed });
  }

  if (url.pathname === "/api/push/test" && req.method === "POST") {
    const body: any = await req.json().catch(() => ({}));
    const vapid = await loadOrCreateVapid(homeDir);
    const result = await sendPushToAll(
      store,
      { title: body.title ?? "Agente", body: body.body ?? "Notificación de prueba." },
      { vapid, fetchFn: opts.fetchFn, userId: body.userId },
    );
    return Response.json({ ok: true, ...result });
  }

  return null;
}

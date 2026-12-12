// Pruebas ronda F (producto): PWA instalable, Web Push VAPID+aes128gcm
// contra endpoint mock, voz STT/TTS contra API mock, multiusuario con
// aislamiento. Correr con AGENT_HOME temporal. Sin claves reales.
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { HOME } from "./tools.ts";
import {
  loadOrCreateVapid,
  vapidPublicKeyBase64Url,
  vapidJwt,
  validateSubscription,
  PushSubscriptionStore,
  encryptPushPayload,
  decryptPushPayload,
  sendPush,
  sendPushToAll,
  handlePwaRoutes,
  b64uEncode,
  b64uDecode,
  type PushSubscription,
} from "./pwa.ts";
import { VoiceClient, VoiceNotConfiguredError, handleVoiceRoutes } from "./voice.ts";
import { UserStore, canApprove, approvalDecision, handleUserRoutes } from "./users.ts";

let total = 0;
let failures = 0;
function check(name: string, ok: boolean) {
  total++;
  console.log(`${ok ? "✓" : "✗"} ${name}`);
  if (!ok) failures++;
}
await mkdir(HOME, { recursive: true });
const subtle = crypto.subtle;

// --- PWA: activos -------------------------------------------------------------
const manifestRes = await handlePwaRoutes(new Request("http://localhost/manifest.webmanifest"));
const manifest: any = await manifestRes!.json();
check("manifest válido e instalable", manifest.name === "Agente personal"
  && manifest.display === "standalone" && manifest.start_url === "/"
  && manifest.icons.some((i: any) => i.sizes === "192x192")
  && manifest.icons.some((i: any) => i.sizes === "512x512" && i.purpose === "maskable"));
for (const [path, size] of [["/icon-192.png", 192], ["/icon-512.png", 512], ["/icon-maskable-512.png", 512]] as const) {
  const res = await handlePwaRoutes(new Request(`http://localhost${path}`));
  const bytes = Buffer.from(await res!.arrayBuffer());
  check(`icono ${path} es PNG ${size}x${size}`,
    bytes.subarray(1, 4).toString() === "PNG"
    && bytes.readUInt32BE(16) === size && bytes.readUInt32BE(20) === size
    && res!.headers.get("content-type") === "image/png");
}
const swRes = await handlePwaRoutes(new Request("http://localhost/sw.js"));
const sw = await swRes!.text();
check("service worker: cache de interfaz, push y sin cachear /api/",
  sw.includes("caches.open") && sw.includes('addEventListener("push"')
  && sw.includes('startsWith("/api/")')
  && swRes!.headers.get("service-worker-allowed") === "/");
check("ruta desconocida devuelve null (la monta server.ts)", (await handlePwaRoutes(new Request("http://localhost/otra"))) === null);

// --- VAPID ---------------------------------------------------------------------
const pwaHome = join(HOME, "pwa-home");
const vapid = await loadOrCreateVapid(pwaHome);
const vapidAgain = await loadOrCreateVapid(pwaHome);
check("VAPID persiste entre cargas", vapidAgain.privateJwk.d === vapid.privateJwk.d);
const publicKey = vapidPublicKeyBase64Url(vapid);
check("clave pública VAPID: punto P-256 sin comprimir",
  b64uDecode(publicKey).length === 65 && b64uDecode(publicKey)[0] === 0x04);
const jwt = await vapidJwt(vapid, "https://push.ejemplo.mx/send/abc", "mailto:prueba@ejemplo.mx");
const [jwtHeader, jwtClaims, jwtSig] = jwt.split(".");
const claims = JSON.parse(b64uDecode(jwtClaims).toString());
const verifyKey = await subtle.importKey("jwk", vapid.publicJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
const jwtValid = await subtle.verify(
  { name: "ECDSA", hash: "SHA-256" }, verifyKey,
  b64uDecode(jwtSig), Buffer.from(`${jwtHeader}.${jwtClaims}`),
);
check("JWT VAPID ES256 verificable con aud/exp/sub correctos",
  jwtValid && claims.aud === "https://push.ejemplo.mx"
  && claims.sub === "mailto:prueba@ejemplo.mx"
  && claims.exp > Math.floor(Date.now() / 1000));
const keyRes = await handlePwaRoutes(new Request("http://localhost/api/push/vapid-public-key"), { homeDir: pwaHome });
const keyBody = await keyRes!.text();
check("la ruta de clave pública no filtra la privada",
  keyBody.includes(publicKey) && !keyBody.includes(vapid.privateJwk.d!));

// --- Suscripción receptora simulada (lo que haría el navegador) ----------------
const receiver = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
const receiverPrivateJwk = await subtle.exportKey("jwk", receiver.privateKey);
const receiverPublic = new Uint8Array(await subtle.exportKey("raw", receiver.publicKey));
const authSecret = b64uEncode(crypto.getRandomValues(new Uint8Array(16)));

// Cifrado aes128gcm ida y vuelta.
const fakeSub: PushSubscription = {
  endpoint: "https://push.ejemplo.mx/send/abc",
  keys: { p256dh: b64uEncode(receiverPublic), auth: authSecret },
};
const encrypted = await encryptPushPayload(fakeSub, JSON.stringify({ title: "Hola", body: "prueba" }));
check("payload cifrado no contiene el claro", !encrypted.includes(Buffer.from("prueba")));
check("payload aes128gcm descifra del lado receptor",
  JSON.parse(await decryptPushPayload(encrypted, receiverPrivateJwk, authSecret)).body === "prueba");
let tamperFails = false;
const tamperedBody = Buffer.from(encrypted);
tamperedBody[tamperedBody.length - 1] ^= 0xff;
await decryptPushPayload(tamperedBody, receiverPrivateJwk, authSecret).catch(() => (tamperFails = true));
check("payload alterado no descifra (tag GCM)", tamperFails);

// Validación de suscripciones.
let badEndpoint = false;
try { validateSubscription({ endpoint: "http://evil.mx/push", keys: fakeSub.keys }); } catch { badEndpoint = true; }
check("endpoint http no-local rechazado", badEndpoint);
let badKeys = false;
try { validateSubscription({ endpoint: "https://push.ejemplo.mx/x", keys: { p256dh: "AAAA", auth: authSecret } }); } catch { badKeys = true; }
check("p256dh inválido rechazado", badKeys);

// --- Endpoint push mock + envío real -------------------------------------------
const received: { headers: Headers; body: Buffer }[] = [];
let pushStatus = 201;
const pushServer = Bun.serve({
  port: 0,
  async fetch(req) {
    received.push({ headers: req.headers, body: Buffer.from(await req.arrayBuffer()) });
    return new Response(null, { status: pushStatus });
  },
});
const endpoint = `http://127.0.0.1:${pushServer.port}/push/abc`;
const store = new PushSubscriptionStore(join(pwaHome, "push-subscriptions.json"));
await store.add({ endpoint, keys: fakeSub.keys, userId: "user-ana" });
await store.add({ endpoint, keys: fakeSub.keys, userId: "user-ana" }); // duplicada
check("suscripciones persistentes sin duplicar endpoint", (await store.list()).length === 1);

const sendResult = await sendPush(
  { endpoint, keys: fakeSub.keys },
  { title: "Agente", body: "Tu tarea terminó" },
  { vapid, subject: "mailto:prueba@ejemplo.mx" },
);
const got = received[received.length - 1];
check("push enviado al endpoint mock (201)", sendResult.ok && sendResult.status === 201);
check("cabeceras VAPID + aes128gcm correctas",
  (got.headers.get("authorization") ?? "").startsWith("vapid t=")
  && (got.headers.get("authorization") ?? "").includes(`k=${publicKey}`)
  && got.headers.get("content-encoding") === "aes128gcm"
  && Number(got.headers.get("ttl")) > 0);
check("el endpoint mock recibe payload cifrado descifrable",
  JSON.parse(await decryptPushPayload(got.body, receiverPrivateJwk, authSecret)).body === "Tu tarea terminó");

// Suscripción muerta (410) se poda al enviar a todas.
pushStatus = 410;
const pruneResult = await sendPushToAll(store, { title: "x", body: "y" }, { vapid });
check("suscripción 410 podada", pruneResult.pruned === 1 && (await store.list()).length === 0);
pushStatus = 201;

// Rutas push: subscribe -> test -> unsubscribe.
const subRes = await handlePwaRoutes(
  new Request("http://localhost/api/push/subscribe", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ subscription: { endpoint, keys: fakeSub.keys }, userId: "user-ana" }),
  }),
  { homeDir: pwaHome, store },
);
check("ruta subscribe guarda la suscripción", subRes!.status === 201 && (await store.list()).length === 1);
const testRes = await handlePwaRoutes(
  new Request("http://localhost/api/push/test", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title: "Prueba", body: "desde ruta" }),
  }),
  { homeDir: pwaHome, store },
);
check("ruta push/test envía a las suscripciones", (await testRes!.json()).sent === 1);
const unsubRes = await handlePwaRoutes(
  new Request("http://localhost/api/push/unsubscribe", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ endpoint }),
  }),
  { homeDir: pwaHome, store },
);
check("ruta unsubscribe borra", (await unsubRes!.json()).removed === true && (await store.list()).length === 0);
pushServer.stop(true);

// --- Voz ------------------------------------------------------------------------
delete process.env.AGENT_VOICE_URL;
delete process.env.AGENT_VOICE_KEY;
delete process.env.AGENT_API_KEY;
const unconfigured = new VoiceClient({ baseUrl: "", apiKey: "" });
check("voz sin configurar: estado honesto", unconfigured.status().configured === false);
let voiceError = "";
await unconfigured.textToSpeech("hola").catch(e => (voiceError = e.name));
check("voz sin clave: error claro, no finge", voiceError === "VoiceNotConfiguredError");
const voice503 = await handleVoiceRoutes(
  new Request("http://localhost/api/voice/tts", { method: "POST", body: JSON.stringify({ text: "hola" }) }),
  unconfigured,
);
check("ruta TTS sin configurar responde 503", voice503!.status === 503);

const VOICE_KEY = "clave-voz-de-prueba-123";
const voiceServer = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (req.headers.get("authorization") !== `Bearer ${VOICE_KEY}`) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    if (url.pathname === "/v1/audio/speech") {
      const body: any = await req.json();
      return new Response(Buffer.from(`AUDIO:${body.input}`), {
        headers: { "Content-Type": "audio/mpeg" },
      });
    }
    if (url.pathname === "/v1/audio/transcriptions") {
      const form = await req.formData();
      const file = form.get("file") as File;
      const text = Buffer.from(await file.arrayBuffer()).toString();
      return Response.json({ text: `transcrito:${text}` });
    }
    return new Response("no", { status: 404 });
  },
});
const voice = new VoiceClient({
  baseUrl: `http://127.0.0.1:${voiceServer.port}/v1`,
  apiKey: VOICE_KEY,
});
const tts = await voice.textToSpeech("Hola Hector");
check("TTS contra mock devuelve audio", Buffer.from(tts.audio).toString() === "AUDIO:Hola Hector" && tts.contentType === "audio/mpeg");
const stt = await voice.speechToText(new TextEncoder().encode("audio-falso"), { filename: "a.webm" });
check("STT contra mock devuelve texto", stt.text === "transcrito:audio-falso");
const badVoice = new VoiceClient({ baseUrl: `http://127.0.0.1:${voiceServer.port}/v1`, apiKey: "clave-equivocada-prueba" });
let badVoiceError = "";
await badVoice.textToSpeech("hola").catch(e => (badVoiceError = e.message));
check("TTS con clave mala: error sin filtrar la clave",
  badVoiceError.includes("401") && !badVoiceError.includes("clave-equivocada"));
const sttRouteForm = new FormData();
sttRouteForm.append("file", new Blob(["desde-ruta"], { type: "audio/webm" }), "a.webm");
const sttRoute = await handleVoiceRoutes(
  new Request("http://localhost/api/voice/stt", { method: "POST", body: sttRouteForm }),
  voice,
);
check("ruta STT multipart funciona", (await sttRoute!.json()).text === "transcrito:desde-ruta");
const voiceJs = await handleVoiceRoutes(new Request("http://localhost/voice.js"), voice);
const voiceJsText = await voiceJs!.text();
check("voice.js de navegador: MediaRecorder + endpoints",
  voiceJsText.includes("MediaRecorder") && voiceJsText.includes("/api/voice/stt") && voiceJsText.includes("/api/voice/tts"));
voiceServer.stop(true);

// --- Multiusuario -----------------------------------------------------------------
const users = new UserStore(join(HOME, "users-test.json"), HOME);
const admin = await users.bootstrapAdmin("Hector", "clave-admin-prueba");
check("bootstrap crea admin", admin.role === "admin" && admin.username === "hector");
let secondBootstrap = false;
await users.bootstrapAdmin("otro", "clave-otra-prueba").catch(() => (secondBootstrap = true));
check("bootstrap solo una vez", secondBootstrap);
const ana = await users.createUser(admin, "ana", "clave-ana-prueba", "usuario");
const invitado = await users.createUser(admin, "visita", "clave-visita-prueba", "invitado");
let nonAdminCreate = false;
await users.createUser(ana, "mallory", "clave-mallory-prueba", "admin").catch(() => (nonAdminCreate = true));
check("un usuario no crea usuarios (ni admins)", nonAdminCreate);
let shortPassword = false;
await users.createUser(admin, "corto", "123", "usuario").catch(() => (shortPassword = true));
check("contraseña corta rechazada", shortPassword);

const session = await users.login("ana", "clave-ana-prueba");
check("login devuelve token y usuario", session.token.length >= 32 && session.user.id === ana.id);
check("authenticate con token válido", (await users.authenticate(session.token))?.username === "ana");
check("authenticate con token falso: null", (await users.authenticate("token-falso")) === null);
let wrongLogin = "";
await users.login("ana", "clave-equivocada").catch(e => (wrongLogin = e.message));
let unknownLogin = "";
await users.login("nadie", "clave-equivocada").catch(e => (unknownLogin = e.message));
check("login fallido no filtra si el usuario existe", wrongLogin === unknownLogin && wrongLogin.length > 0);
const usersFileRaw = await readFile(join(HOME, "users-test.json"), "utf8");
check("en disco no hay contraseñas ni tokens en claro",
  !usersFileRaw.includes("clave-ana-prueba") && !usersFileRaw.includes(session.token)
  && usersFileRaw.includes("scrypt"));

// Aprobaciones según rol.
check("invitado no aprueba consequential", !canApprove(invitado, { consequential: true, ownerId: invitado.id }));
check("usuario aprueba lo suyo", canApprove(ana, { consequential: true, ownerId: ana.id }));
check("usuario no aprueba lo ajeno", !canApprove(ana, { consequential: true, ownerId: admin.id }));
check("admin aprueba todo", canApprove(admin, { consequential: true, ownerId: ana.id }));
check("no-consequential no requiere aprobación", canApprove(invitado, { consequential: false }));
check("la decisión explica el porqué", approvalDecision(invitado, { consequential: true }).reason.includes("invitado"));

// Memoria aislada por usuario.
await users.appendUserMemory(ana.id, "Ana prefiere café de Colima (prueba)");
await users.appendUserMemory(invitado.id, "La visita solo mira (prueba)");
const anaMemory = await users.readUserMemory(ana.id);
const visitaMemory = await users.readUserMemory(invitado.id);
check("memoria aislada: cada quien ve lo suyo",
  anaMemory.includes("café de Colima") && !anaMemory.includes("solo mira")
  && visitaMemory.includes("solo mira") && !visitaMemory.includes("café"));
let traversal = false;
await users.writeUserMemory(ana.id, "x", "../MEMORY.md").catch(() => (traversal = true));
check("traversal fuera del home del usuario rechazado", traversal);
let badId = false;
try { users.userHome("../../etc"); } catch { badId = true; }
check("id de usuario inválido rechazado", badId);

// Roles, contraseña y sesiones.
let demoteLastAdmin = false;
await users.setRole(admin, admin.id, "usuario").catch(() => (demoteLastAdmin = true));
check("no se degrada al último admin", demoteLastAdmin);
await users.changePassword(ana, ana.id, "clave-ana-nueva-prueba", "clave-ana-prueba");
check("cambiar contraseña revoca sesiones", (await users.authenticate(session.token)) === null);
const session2 = await users.login("ana", "clave-ana-nueva-prueba");
check("login con contraseña nueva", session2.user.id === ana.id);
check("logout invalida el token", (await users.logout(session2.token)) && (await users.authenticate(session2.token)) === null);
await users.setDisabled(admin, invitado.id, true);
let disabledLogin = false;
await users.login("visita", "clave-visita-prueba").catch(() => (disabledLogin = true));
check("usuario deshabilitado no entra", disabledLogin);

// Rutas de usuarios.
const routeUsers = new UserStore(join(HOME, "users-routes.json"), HOME);
const bootRes = await handleUserRoutes(new Request("http://localhost/api/auth/bootstrap", {
  method: "POST", body: JSON.stringify({ username: "jefa", password: "clave-jefa-prueba" }),
}), routeUsers);
check("ruta bootstrap crea admin", bootRes!.status === 201);
const loginRes = await handleUserRoutes(new Request("http://localhost/api/auth/login", {
  method: "POST", body: JSON.stringify({ username: "jefa", password: "clave-jefa-prueba" }),
}), routeUsers);
const loginBody: any = await loginRes!.json();
const meRes = await handleUserRoutes(new Request("http://localhost/api/auth/me", {
  headers: { Authorization: `Bearer ${loginBody.token}` },
}), routeUsers);
check("ruta login + me con Bearer", (await meRes!.json()).user.username === "jefa");
const listRes = await handleUserRoutes(new Request("http://localhost/api/users", {
  headers: { Authorization: `Bearer ${loginBody.token}` },
}), routeUsers);
const listBody: any = await listRes!.json();
check("ruta lista usuarios sin hashes", listBody.users.length === 1 && !JSON.stringify(listBody).includes("scrypt"));
const noAuthRes = await handleUserRoutes(new Request("http://localhost/api/users"), routeUsers);
check("ruta usuarios sin sesión: 401", noAuthRes!.status === 401);
check("ruta desconocida devuelve null", (await handleUserRoutes(new Request("http://localhost/otra"), routeUsers)) === null);

console.log(failures === 0
  ? `\nRONDA F: TODAS LAS PRUEBAS PASARON (${total}/${total})`
  : `\nRONDA F: ${failures} FALLOS de ${total}`);
process.exit(failures === 0 ? 0 : 1);

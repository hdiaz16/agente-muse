// Pruebas ronda B (conectores de verdad) con mocks locales: OAuth Google
// con redirección local + refresco, MIME completo, borradores IMAP/Gmail,
// Drive/Docs, Telegram, Meta, lugares y límites 429/Retry-After.
//   AGENT_HOME=$(mktemp -d) bun run src/test-ronda-b.ts
import { createServer } from "node:net";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { HOME } from "./tools.ts";
import { Vault } from "./security/vault.ts";
import { IdempotencyStore } from "./robustez.ts";
import { GoogleOAuth, GOOGLE_SCOPES } from "./connectors/oauth.ts";
import { buildMessage, parseMessage, replyHeaders } from "./connectors/mime.ts";
import { GmailClient } from "./connectors/google.ts";
import { GoogleDriveClient } from "./connectors/drive.ts";
import { TelegramClient } from "./connectors/telegram.ts";
import { MetaClient } from "./connectors/meta.ts";
import { PlacesClient } from "./connectors/places.ts";
import { ImapClient, smtpSend, type MailConfig } from "./connectors/mail.ts";
import { idempotentFetch, parseRetryAfter, rateLimitedFetch } from "./connectors/ratelimit.ts";
import { connectorsNamespace, connectorStatus } from "./connectors/index.ts";

let failures = 0;
let total = 0;
function check(name: string, ok: boolean) {
  total++;
  console.log(`${ok ? "✓" : "✗"} ${name}`);
  if (!ok) failures++;
}
await mkdir(HOME, { recursive: true });

// --- Mock HTTP general ---
const seen: Record<string, any> = {};
const counts: Record<string, number> = {};
const bump = (k: string) => (counts[k] = (counts[k] ?? 0) + 1);
let flaky429 = 0;
let telegram429 = true;

const mock = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname;
    const bodyText = req.method === "POST" || req.method === "PUT" ? await req.text() : "";
    const json = (obj: any, status = 200, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json", ...headers } });

    if (path === "/token") {
      const form = Object.fromEntries(new URLSearchParams(bodyText));
      seen.tokenForm = form;
      if (form.grant_type === "authorization_code") {
        bump("exchange");
        return json({ access_token: "access-uno", refresh_token: "refresh-uno", expires_in: 1, scope: "s1", token_type: "Bearer" });
      }
      if (form.grant_type === "refresh_token") {
        bump("refresh");
        if (form.refresh_token !== "refresh-uno") return json({ error: "invalid_grant" }, 400);
        return json({ access_token: "access-dos", expires_in: 3600, token_type: "Bearer" });
      }
      return json({ error: "grant desconocido" }, 400);
    }
    if (path === "/flaky") {
      bump("flaky");
      if (++flaky429 <= 2) return new Response("lento", { status: 429, headers: { "Retry-After": "2" } });
      return new Response("por-fin-ok");
    }
    if (path === "/siempre429") { bump("siempre429"); return new Response("no", { status: 429, headers: { "Retry-After": "0" } }); }
    if (path === "/escritura") { bump("escritura"); return json({ id: "w1" }); }

    if (path.startsWith("/gmail/")) {
      if (path.endsWith("/messages/send")) { bump("gmailSend"); seen.gmailSend = JSON.parse(bodyText); return json({ id: "sent-9" }); }
      if (path.endsWith("/drafts") && req.method === "POST") { bump("gmailDraft"); seen.gmailDraft = JSON.parse(bodyText); return json({ id: "draft-9" }); }
      if (path.endsWith("/drafts")) return json({ drafts: [{ id: "draft-9", message: { id: "m9" } }] });
      return json({}, 404);
    }
    if (path.startsWith("/drive/")) {
      if (path === "/drive/files" && req.method === "GET") {
        seen.driveQuery = url.searchParams.get("q");
        return json({ files: [{ id: "f1", name: "notas.txt", mimeType: "text/plain", modifiedTime: "hoy" }] });
      }
      if (path === "/drive/files/f1" && url.searchParams.get("alt") === "media") return new Response("contenido drive");
      if (path === "/drive/files/f1" && req.method === "GET") return json({ id: "f1", name: "notas.txt", mimeType: "text/plain" });
      if (path === "/drive/files/doc1" && req.method === "GET") return json({ id: "doc1", name: "Doc", mimeType: "application/vnd.google-apps.document" });
      if (path === "/drive/files/doc1/export") return new Response("texto exportado");
      if (path === "/drive/files/f1" && req.method === "DELETE") { bump("driveDelete"); return new Response(null, { status: 204 }); }
      return json({}, 404);
    }
    if (path.startsWith("/upload/")) { bump("driveUpload"); seen.driveUpload = bodyText; return json({ id: "f-nuevo" }); }
    if (path.startsWith("/docs/")) {
      if (path === "/docs/documents" && req.method === "POST") { seen.docCreate = JSON.parse(bodyText); return json({ documentId: "doc-nuevo" }); }
      if (path.endsWith(":batchUpdate")) { bump("docBatch"); seen.docBatch = JSON.parse(bodyText); return json({}); }
      if (path === "/docs/documents/doc1") {
        return json({ title: "Mi doc", body: { content: [
          { paragraph: { elements: [{ textRun: { content: "Primera línea\n" } }] } },
          { paragraph: { elements: [{ textRun: { content: "Segunda línea\n" } }] } },
        ] } });
      }
      return json({}, 404);
    }
    if (path.startsWith("/telegram/")) {
      const method = path.split("/").pop();
      seen.telegramAuthPath = path;
      if (method === "getMe") return json({ ok: true, result: { id: 42, first_name: "Bot", username: "agente_bot" } });
      if (method === "getUpdates") return json({ ok: true, result: [{ update_id: 5, message: { chat: { id: 99 }, from: { first_name: "Hector" }, text: "hola bot" } }] });
      if (method === "sendMessage") {
        bump("telegramSend");
        if (telegram429) {
          telegram429 = false;
          return json({ ok: false, description: "Too Many Requests", parameters: { retry_after: 3 } }, 429);
        }
        seen.telegramSend = JSON.parse(bodyText);
        return json({ ok: true, result: { message_id: 77 } });
      }
      if (method === "sendPhoto") return json({ ok: true, result: { message_id: 78 } });
      return json({ ok: false, description: "metodo no" }, 404);
    }
    if (path.startsWith("/meta/")) {
      seen.metaAuth = req.headers.get("authorization");
      if (path === "/meta/page1" && req.method === "GET") return json({ id: "page1", name: "Anieducando", followers_count: 2357 });
      if (path === "/meta/page1/posts") return json({ data: [{ id: "p1", message: "post de prueba", created_time: "hoy" }] });
      if (path === "/meta/page1/feed") { bump("metaPublish"); seen.metaPublish = JSON.parse(bodyText); return json({ id: "page1_post9" }); }
      if (path === "/meta/ig1" && req.method === "GET") return json({ username: "anieducando", followers_count: 100, media_count: 7 });
      if (path === "/meta/ig1/media" && req.method === "GET") return json({ data: [{ id: "m1", caption: "foto", timestamp: "hoy" }] });
      if (path === "/meta/ig1/media" && req.method === "POST") { bump("igContainer"); return json({ id: "container1" }); }
      if (path === "/meta/ig1/media_publish") { bump("igPublish"); seen.igPublish = JSON.parse(bodyText); return json({ id: "ig-media9" }); }
      return json({ error: { message: "ruta no" } }, 404);
    }
    if (path.startsWith("/places/")) {
      seen.placesKey = url.searchParams.get("key");
      if (path === "/places/textsearch/json") {
        seen.placesQuery = url.searchParams.get("query");
        return json({ status: "OK", results: [{ place_id: "pl1", name: "Café Centro", formatted_address: "Colima", rating: 4.8, user_ratings_total: 120 }] });
      }
      if (path === "/places/details/json") {
        return json({ status: "OK", result: { name: "Café Centro", formatted_address: "Colima", formatted_phone_number: "312-000-0000", rating: 4.8, opening_hours: { weekday_text: ["lunes: 8-20"] } } });
      }
      return json({ status: "INVALID_REQUEST" });
    }
    return new Response("no", { status: 404 });
  },
});
const base = `http://127.0.0.1:${mock.port}`;

// --- OAuth Google contra mock ---
{
  process.env.AGENT_GOOGLE_CLIENT_ID = "cliente-prueba";
  process.env.AGENT_GOOGLE_CLIENT_SECRET = "secreto-cliente-prueba";
  const vaultFile = join(HOME, "vault-oauth.json");
  const vault = new Vault(vaultFile, "frase-de-prueba");
  const oauth = new GoogleOAuth(vault, fetch, `${base}/auth`, `${base}/token`);
  check("oauth: sin tokens al inicio", !(await oauth.hasTokens()));
  const flow = await oauth.startFlow({ scopes: [GOOGLE_SCOPES.gmail, GOOGLE_SCOPES.drive] });
  const authUrl = new URL(flow.url);
  check("oauth: URL con PKCE, state y redirección 127.0.0.1 efímera",
    authUrl.searchParams.get("code_challenge_method") === "S256" &&
    Boolean(authUrl.searchParams.get("code_challenge")) &&
    Boolean(authUrl.searchParams.get("state")) &&
    flow.redirectUri.startsWith("http://127.0.0.1:") &&
    authUrl.searchParams.get("access_type") === "offline");
  const callback = `${flow.redirectUri}?code=codigo-prueba&state=${authUrl.searchParams.get("state")}`;
  const res = await fetch(callback);
  const done = await flow.waitForTokens();
  check("oauth: intercambio de código completado", res.ok && counts.exchange === 1 && done.expiresAt > 0);
  check("oauth: el intercambio mandó code_verifier (PKCE)",
    Boolean(seen.tokenForm.code_verifier) && seen.tokenForm.grant_type === "authorization_code");
  const vaultRaw = await readFile(vaultFile, "utf8");
  check("oauth: tokens solo en bóveda cifrada (no en claro)",
    (await oauth.hasTokens()) && !vaultRaw.includes("access-uno") && !vaultRaw.includes("refresh-uno"));
  // expires_in=1 -> vencido según margen: refresco automático.
  const token = await oauth.getAccessToken();
  check("oauth: refresco automático al vencer", token === "access-dos" && counts.refresh === 1);
  const token2 = await oauth.getAccessToken();
  check("oauth: token vigente se reusa sin refrescar", token2 === "access-dos" && counts.refresh === 1);

  // state incorrecto -> aborta
  const flow2 = await oauth.startFlow({ scopes: [GOOGLE_SCOPES.gmail] });
  const bad = await fetch(`${flow2.redirectUri}?code=x&state=incorrecto`);
  const rejected = await flow2.waitForTokens().catch(e => e);
  check("oauth: state incorrecto aborta el flujo", bad.status === 400 && rejected instanceof Error);
}

// --- MIME construir/parsear ---
{
  const attachmentB64 = Buffer.from("contenido del adjunto ñ").toString("base64");
  const raw = buildMessage({
    from: "hector@ejemplo.mx",
    to: "ana@ejemplo.mx",
    cc: "copia@ejemplo.mx",
    subject: "Cotización ñandú",
    text: "Hola Ana,\n¿cómo estás?\nSaludos",
    html: "<p>Hola <b>Ana</b></p>",
    attachments: [{ filename: "notas.txt", contentType: "text/plain", contentBase64: attachmentB64 }],
    inReplyTo: "<original@ejemplo.mx>",
    references: ["<raiz@ejemplo.mx>"],
    messageId: "<nuevo@ejemplo.mx>",
  });
  check("mime: multipart/mixed con alternative dentro",
    raw.includes("multipart/mixed") && raw.includes("multipart/alternative"));
  const parsed = parseMessage(raw);
  check("mime: asunto con acentos decodificado (RFC 2047)", parsed.subject === "Cotización ñandú");
  check("mime: texto plano recuperado", parsed.text.includes("¿cómo estás?"));
  check("mime: html recuperado", (parsed.html ?? "").includes("<b>Ana</b>"));
  check("mime: adjunto base64 íntegro",
    parsed.attachments.length === 1 &&
    Buffer.from(parsed.attachments[0].contentBase64, "base64").toString("utf8") === "contenido del adjunto ñ");
  check("mime: hilo In-Reply-To/References/Message-ID",
    parsed.inReplyTo === "<original@ejemplo.mx>" &&
    parsed.references.join(" ") === "<raiz@ejemplo.mx> <original@ejemplo.mx>" &&
    parsed.messageId === "<nuevo@ejemplo.mx>");
  const reply = replyHeaders(parsed);
  check("mime: cabeceras de respuesta en hilo",
    reply.subject.startsWith("Re: ") && reply.inReplyTo === "<nuevo@ejemplo.mx>" &&
    reply.references.includes("<nuevo@ejemplo.mx>"));
  const simple = parseMessage(buildMessage({ to: "a@b.mx", subject: "Simple", text: "cuerpo simple" }));
  check("mime: mensaje simple sin multipart", simple.text === "cuerpo simple" && simple.attachments.length === 0);
}

// --- IMAP borrador (APPEND) y lectura parseada; SMTP con adjunto ---
{
  let appended = "";
  const imapServer = createServer(socket => {
    socket.write("* OK IMAP mock\r\n");
    let buf = "";
    let appendTag: string | null = null;
    let appendLeft = 0;
    socket.on("data", chunk => {
      buf += chunk.toString();
      while (true) {
        if (appendTag) {
          const take = Math.min(appendLeft, buf.length);
          appended += buf.slice(0, take);
          buf = buf.slice(take);
          appendLeft -= take;
          if (appendLeft > 0) return;
          if (buf.startsWith("\r\n")) buf = buf.slice(2);
          socket.write(`${appendTag} OK APPEND completado\r\n`);
          appendTag = null;
          continue;
        }
        const idx = buf.indexOf("\r\n");
        if (idx < 0) return;
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const [tag, cmd] = line.split(" ");
        if (cmd === "LOGIN") socket.write(`${tag} OK\r\n`);
        else if (cmd === "SELECT") socket.write(`${tag} OK SELECT\r\n`);
        else if (cmd === "APPEND") {
          appendTag = tag;
          appendLeft = Number(line.match(/\{(\d+)\}/)?.[1] ?? 0);
          socket.write("+ listo para el literal\r\n");
        } else if (cmd === "FETCH") {
          const msg = buildMessage({
            from: "ana@ejemplo.mx", to: "hector@ejemplo.mx", subject: "Con adjunto",
            text: "cuerpo imap", messageId: "<imap1@ejemplo.mx>",
            attachments: [{ filename: "a.txt", contentBase64: Buffer.from("hola").toString("base64") }],
          });
          socket.write(`* 1 FETCH (BODY[] {${msg.length}}\r\n`);
          socket.write(msg + ")\r\n");
          socket.write(`${tag} OK FETCH\r\n`);
        } else if (cmd === "LOGOUT") { socket.write("* BYE\r\n"); socket.write(`${tag} OK\r\n`); }
        else socket.write(`${tag} OK\r\n`);
      }
    });
  });
  await new Promise<void>(r => imapServer.listen(0, "127.0.0.1", r));
  const imapPort = (imapServer.address() as any).port;
  const cfg: MailConfig = {
    imapHost: "127.0.0.1", imapPort, smtpHost: "127.0.0.1", smtpPort: 0,
    user: "hector@ejemplo.mx", password: "clave-prueba", secure: false,
  };
  const imap = await ImapClient.connect(cfg);
  const draftRaw = buildMessage({ from: cfg.user, to: "ana@ejemplo.mx", subject: "Borrador ñ", text: "sin enviar" });
  const draftRes = await imap.appendDraft(draftRaw, "Drafts");
  check("imap: borrador APPEND guardado con literal", draftRes.includes("Drafts") && appended.includes("sin enviar"));
  const parsed = await imap.fetchParsed("INBOX", 1);
  check("imap: lectura completa parsea MIME y adjuntos",
    parsed.subject === "Con adjunto" && parsed.text.includes("cuerpo imap") &&
    parsed.attachments[0]?.filename === "a.txt" && parsed.messageId === "<imap1@ejemplo.mx>");
  await imap.close();
  imapServer.close();

  let smtpData = "";
  const smtpServer = createServer(socket => {
    socket.write("220 smtp.mock\r\n");
    let buf = "";
    let state = "cmd";
    socket.on("data", chunk => {
      buf += chunk.toString();
      let idx;
      while ((idx = buf.indexOf("\r\n")) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        if (state === "data") {
          smtpData += line + "\n";
          if (line === ".") { state = "cmd"; socket.write("250 encolado\r\n"); }
          continue;
        }
        if (state === "user") { state = "pass"; socket.write("334 UGFzc3dvcmQ6\r\n"); continue; }
        if (state === "pass") { state = "cmd"; socket.write("235 ok\r\n"); continue; }
        if (line.startsWith("EHLO")) socket.write("250 AUTH LOGIN\r\n");
        else if (line === "AUTH LOGIN") { state = "user"; socket.write("334 VXNlcm5hbWU6\r\n"); }
        else if (line === "DATA") { state = "data"; socket.write("354 adelante\r\n"); }
        else if (line === "QUIT") socket.write("221 bye\r\n");
        else socket.write("250 ok\r\n");
      }
    });
  });
  await new Promise<void>(r => smtpServer.listen(0, "127.0.0.1", r));
  cfg.smtpPort = (smtpServer.address() as any).port;
  await smtpSend(cfg, {
    to: "ana@ejemplo.mx", subject: "Con adjunto", body: "ver adjunto",
    html: "<p>ver adjunto</p>",
    attachments: [{ filename: "datos.csv", contentType: "text/csv", contentBase64: Buffer.from("a,b\n1,2").toString("base64") }],
    inReplyTo: "<original@ejemplo.mx>",
  });
  check("smtp: MIME multipart con adjunto e hilo",
    smtpData.includes("multipart/mixed") && smtpData.includes("datos.csv") &&
    smtpData.includes("In-Reply-To: <original@ejemplo.mx>"));
  smtpServer.close();
}

// --- Gmail borradores / envío en hilo con adjunto ---
{
  process.env.AGENT_GMAIL_TOKEN = "gmail-token-prueba";
  const gmail = new GmailClient(fetch, `${base}/gmail`);
  const sent = await gmail.send("ana@ejemplo.mx", "Re: Hola", "respuesta", {
    inReplyTo: "<orig@ejemplo.mx>", threadId: "hilo1",
    attachments: [{ filename: "x.txt", contentBase64: Buffer.from("x").toString("base64") }],
  });
  const rawDecoded = Buffer.from(seen.gmailSend.raw.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
  check("gmail: envío MIME en hilo con adjunto",
    sent.includes("sent-9") && seen.gmailSend.threadId === "hilo1" &&
    rawDecoded.includes("In-Reply-To: <orig@ejemplo.mx>") && rawDecoded.includes("x.txt"));
  const draft = await gmail.createDraft("ana@ejemplo.mx", "Borrador", "sin enviar");
  check("gmail: borrador vía drafts API", draft.includes("draft-9") && counts.gmailDraft === 1);
  check("gmail: lista de borradores", (await gmail.listDrafts()).includes("draft-9"));
}

// --- Drive / Docs ---
{
  process.env.AGENT_DRIVE_TOKEN = "drive-token-prueba";
  const drive = new GoogleDriveClient(fetch, `${base}/drive`, undefined, {
    uploadBase: `${base}/upload`, docsBase: `${base}/docs`,
  });
  check("drive: lista archivos", (await drive.listFiles("name contains 'notas'")).includes("notas.txt"));
  check("drive: lee archivo de texto", (await drive.readFile("f1")) === "contenido drive");
  check("drive: exporta Google Doc a texto", (await drive.readFile("doc1")) === "texto exportado");
  const created = await drive.createFile("nuevo.txt", "hola drive");
  check("drive: sube archivo multipart",
    created.includes("f-nuevo") && seen.driveUpload.includes("nuevo.txt") && seen.driveUpload.includes("hola drive"));
  check("drive: borra archivo", (await drive.deleteFile("f1")).includes("f1") && counts.driveDelete === 1);
  check("docs: lee documento como texto", (await drive.readDoc("doc1")).includes("Primera línea"));
  const doc = await drive.createDoc("Título nuevo", "texto inicial");
  check("docs: crea documento con texto (batchUpdate)",
    doc.includes("doc-nuevo") && counts.docBatch === 1 &&
    JSON.stringify(seen.docBatch).includes("texto inicial"));
}

// --- Telegram (con 429 retry_after en cuerpo) ---
{
  process.env.AGENT_TELEGRAM_BOT_TOKEN = "telegram-token-prueba";
  const waits: number[] = [];
  const telegram = new TelegramClient(fetch, `${base}/telegram`, undefined, {
    sleep: async ms => { waits.push(ms); },
  });
  check("telegram: getMe", (await telegram.getMe()).includes("@agente_bot"));
  check("telegram: getUpdates", (await telegram.getUpdates()).includes("hola bot"));
  const sent = await telegram.sendMessage(99, "respuesta del agente");
  check("telegram: envío tras 429 con retry_after del cuerpo",
    sent.includes("77") && waits.includes(3000) && seen.telegramSend.text === "respuesta del agente");
}

// --- Meta Facebook/Instagram ---
{
  process.env.AGENT_META_TOKEN = "meta-token-prueba";
  const meta = new MetaClient(fetch, `${base}/meta`);
  check("meta: info de Página", (await meta.pageInfo("page1")).includes("Anieducando"));
  check("meta: posts de Página", (await meta.pagePosts("page1")).includes("post de prueba"));
  const post = await meta.publishPagePost("page1", "nuevo post", "https://youtube.com/@anieducando");
  check("meta: publica en Página con token en cabecera",
    post.includes("page1_post9") && seen.metaAuth === "Bearer meta-token-prueba" &&
    seen.metaPublish.link.includes("youtube"));
  check("meta: perfil IG", (await meta.igProfile("ig1")).includes("@anieducando"));
  check("meta: media IG", (await meta.igMedia("ig1")).includes("foto"));
  const ig = await meta.publishIgPhoto("ig1", "https://ejemplo.mx/foto.jpg", "caption");
  check("meta: publica foto IG en dos pasos",
    ig.includes("ig-media9") && counts.igContainer === 1 && seen.igPublish.creation_id === "container1");
}

// --- Lugares ---
{
  process.env.AGENT_PLACES_API_KEY = "places-key-prueba";
  const places = new PlacesClient(fetch, `${base}/places`);
  const found = await places.searchText("cafeterías en Colima");
  check("lugares: búsqueda de texto con clave configurada",
    found.includes("Café Centro") && seen.placesKey === "places-key-prueba" &&
    seen.placesQuery === "cafeterías en Colima");
  const detail = await places.details("pl1");
  check("lugares: detalle con teléfono y aviso sin web",
    detail.includes("312-000-0000") && detail.includes("(sin sitio)"));
}

// --- Límites por API: 429/Retry-After + idempotencia en escrituras ---
{
  check("ratelimit: parseRetryAfter segundos y fecha",
    parseRetryAfter("3") === 3000 &&
    parseRetryAfter(new Date(Date.now() + 5000).toUTCString())! > 3000);
  const waits: number[] = [];
  const limited = rateLimitedFetch(fetch, { sleep: async ms => { waits.push(ms); } });
  const res = await limited(`${base}/flaky`);
  check("ratelimit: 429 con Retry-After se espera y reanuda hasta 200",
    res.status === 200 && (await res.text()) === "por-fin-ok" &&
    waits.length === 2 && waits.every(w => w === 2000));
  const res429 = await limited(`${base}/siempre429`);
  check("ratelimit: 429 persistente devuelve la respuesta tras reintentos",
    res429.status === 429 && counts.siempre429 === 5);
  let netAttempts = 0;
  const netFlaky = rateLimitedFetch(
    (async () => {
      if (++netAttempts < 3) throw new Error("ECONNRESET");
      return new Response("ok-red");
    }) as any,
    { sleep: async () => {} },
  );
  check("ratelimit: errores de red se reintentan", (await (await netFlaky("http://x")).text()) === "ok-red");

  const store = new IdempotencyStore(HOME);
  const first = await idempotentFetch(store, "escritura-1", fetch, `${base}/escritura`, { method: "POST" });
  const replay = await idempotentFetch(new IdempotencyStore(HOME), "escritura-1", fetch, `${base}/escritura`, { method: "POST" });
  check("ratelimit+idempotencia: escritura no se repite con la misma clave ni tras reinicio",
    counts.escritura === 1 && !first.replayed && replay.replayed && replay.body === first.body);
}

// --- Registro en el namespace + estado sin secretos ---
{
  process.env.AGENT_DRIVE_API_URL = `${base}/drive`;
  process.env.AGENT_TELEGRAM_API_URL = `${base}/telegram`;
  process.env.AGENT_META_API_URL = `${base}/meta`;
  process.env.AGENT_PLACES_API_URL = `${base}/places`;
  const ns = connectorsNamespace({ home: HOME });
  const tool = (n: string) => ns.tools.find(t => t.name === n);
  const expected = [
    "google_oauth_start", "mail_draft", "mail_read_full", "gmail_draft", "gmail_drafts",
    "drive_list", "drive_read", "drive_create_file", "drive_delete_file", "docs_read",
    "docs_create", "telegram_me", "telegram_updates", "telegram_send", "telegram_send_photo",
    "meta_page_info", "meta_page_posts", "meta_publish_post", "meta_ig_profile",
    "meta_ig_media", "meta_publish_ig", "places_search", "places_details",
  ];
  check("namespace: todas las herramientas nuevas registradas",
    expected.every(n => tool(n) !== undefined));
  const writes = ["mail_draft", "gmail_draft", "drive_create_file", "drive_delete_file",
    "docs_create", "telegram_send", "meta_publish_post", "meta_publish_ig", "google_oauth_start"];
  check("namespace: escrituras nuevas son consequential (aprobación)",
    writes.every(n => tool(n)?.consequential === true));
  const reads = ["drive_list", "telegram_updates", "meta_page_posts", "places_search"];
  check("namespace: lecturas nuevas libres", reads.every(n => !tool(n)?.consequential));

  const before = counts.telegramSend ?? 0;
  const t1 = await tool("telegram_send")!.run({ chatId: "99", text: "una vez", idempotencyKey: "tg-1" });
  const t2 = await tool("telegram_send")!.run({ chatId: "99", text: "una vez", idempotencyKey: "tg-1" });
  check("namespace: idempotencyKey evita duplicar el envío",
    t1 === t2 && (counts.telegramSend ?? 0) === before + 1);
  check("namespace: drive_list y places_search funcionan vía herramientas",
    (await tool("drive_list")!.run({})).includes("notas.txt") &&
    (await tool("places_search")!.run({ query: "café" })).includes("Café Centro"));

  const status = await connectorStatus({ home: HOME });
  check("namespace: estado incluye conectores nuevos sin revelar secretos",
    status.includes("Telegram") && status.includes("Meta Graph") && status.includes("Lugares") &&
    !status.includes("telegram-token-prueba") && !status.includes("meta-token-prueba") &&
    !status.includes("places-key-prueba") && !status.includes("secreto-cliente-prueba"));
}

mock.stop(true);
console.log(
  failures === 0
    ? `\nRONDA B: TODAS LAS PRUEBAS PASARON (${total} verificaciones)`
    : `\nRONDA B: ${failures}/${total} FALLOS`,
);
process.exit(failures === 0 ? 0 : 1);

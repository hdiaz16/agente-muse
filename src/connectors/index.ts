// Registro diferido de conectores: correo IMAP/SMTP, Gmail, Google
// Calendar y GitHub (capa 1) + Drive/Docs, Telegram, Meta (Facebook/
// Instagram), lugares y OAuth de Google (ronda B). Lecturas libres;
// escrituras tras la compuerta de aprobación (consequential) y con
// idempotencia opcional por clave (ronda A): si la herramienta recibe
// idempotencyKey, el efecto no se repite con la misma clave ni tras
// reinicio. Todo contenido externo llega etiquetado (anti-inyección).
import type { Namespace } from "../tools.ts";
import type { FetchFn } from "../web.ts";
import { wrapExternal } from "../security/injection.ts";
import type { Vault } from "../security/vault.ts";
import { IdempotencyStore, idempotent } from "../robustez.ts";
import { ImapClient, mailConfigFromEnv, smtpSend } from "./mail.ts";
import { buildMessage } from "./mime.ts";
import { GmailClient, GoogleCalendarClient } from "./google.ts";
import { GitHubClient } from "./github.ts";
import { GoogleDriveClient } from "./drive.ts";
import { TelegramClient } from "./telegram.ts";
import { MetaClient } from "./meta.ts";
import { PlacesClient } from "./places.ts";
import { GoogleOAuth, GOOGLE_SCOPES } from "./oauth.ts";

export interface ConnectorDeps {
  fetchFn?: FetchFn;
  vault?: Vault;
  home?: string; // para el registro de idempotencia
  idempotency?: IdempotencyStore;
  oauth?: GoogleOAuth;
}

export async function connectorStatus(deps: ConnectorDeps = {}): Promise<string> {
  const cfg = await mailConfigFromEnv(deps.vault);
  const has = (v?: string) => (v ? "configurado" : "sin configurar");
  const oauth = deps.oauth ?? new GoogleOAuth(deps.vault, deps.fetchFn);
  const oauthState = (await oauth.hasTokens())
    ? "conectado (tokens en bóveda, refresco automático)"
    : (await oauth.configured())
      ? "cliente configurado, falta autorizar (google_oauth_start)"
      : "sin configurar";
  return [
    `correo IMAP (${cfg.imapHost ?? "-"}): ${has(cfg.imapHost && cfg.user && cfg.password ? "x" : undefined)}`,
    `correo SMTP (${cfg.smtpHost ?? "-"}): ${has(cfg.smtpHost && cfg.user && cfg.password ? "x" : undefined)}`,
    `Gmail API: ${has(process.env.AGENT_GMAIL_TOKEN)} (o bóveda gmail_token, o OAuth Google)`,
    `Google Calendar API: ${has(process.env.AGENT_GCAL_TOKEN)} (o bóveda gcal_token, o OAuth Google)`,
    `Google Drive/Docs API: ${has(process.env.AGENT_DRIVE_TOKEN)} (o bóveda drive_token, o OAuth Google)`,
    `OAuth Google: ${oauthState}`,
    `GitHub REST: ${has(process.env.AGENT_GITHUB_TOKEN)} (o bóveda github_token)`,
    `Telegram Bot: ${has(process.env.AGENT_TELEGRAM_BOT_TOKEN)} (o bóveda telegram_bot_token)`,
    `Meta Graph (Facebook/Instagram): ${has(process.env.AGENT_META_TOKEN)} (o bóveda meta_token)`,
    `Lugares/mapas: ${has(process.env.AGENT_PLACES_API_KEY)} (o bóveda places_api_key)`,
  ].join("\n");
}

const str = { type: "string" } as const;
const num = { type: "number" } as const;
const strArray = { type: "array", items: { type: "string" } } as const;
const attachmentsParam = {
  type: "array",
  items: {
    type: "object",
    properties: { filename: str, contentType: str, contentBase64: str },
    required: ["filename", "contentBase64"],
  },
} as const;
const idem = { idempotencyKey: str } as const;

export function connectorsNamespace(deps: ConnectorDeps = {}): Namespace {
  const oauth = deps.oauth ?? new GoogleOAuth(deps.vault, deps.fetchFn);
  const tokenProvider = oauth.tokenProvider();
  const gmail = new GmailClient(deps.fetchFn, undefined, deps.vault, { tokenProvider });
  const gcal = new GoogleCalendarClient(deps.fetchFn, undefined, deps.vault, { tokenProvider });
  const drive = new GoogleDriveClient(deps.fetchFn, undefined, deps.vault, { tokenProvider });
  const github = new GitHubClient(deps.fetchFn, undefined, deps.vault);
  const telegram = new TelegramClient(deps.fetchFn, undefined, deps.vault);
  const meta = new MetaClient(deps.fetchFn, undefined, deps.vault);
  const places = new PlacesClient(deps.fetchFn, undefined, deps.vault);
  const idemStore = deps.idempotency ?? new IdempotencyStore(deps.home);
  const once = <T>(key: string | undefined, action: string, fn: () => Promise<T>) =>
    idempotent(idemStore, key, action, fn);
  const withImap = async <T>(fn: (c: ImapClient) => Promise<T>): Promise<T> => {
    const client = await ImapClient.connect(await mailConfigFromEnv(deps.vault));
    try {
      return await fn(client);
    } finally {
      await client.close();
    }
  };

  return {
    name: "connectors",
    description:
      "Conectores: correo IMAP/SMTP, Gmail, Calendar, Drive/Docs, GitHub, Telegram, Meta, lugares, OAuth Google",
    tools: [
      {
        name: "connectors_status",
        description: "Estado de configuración de cada conector (sin revelar secretos)",
        parameters: { type: "object", properties: {} },
        run: async () => connectorStatus(deps),
      },
      {
        name: "google_oauth_start",
        description:
          "Inicia la conexión OAuth con Google: devuelve una URL para que el usuario autorice en su navegador; los tokens quedan en la bóveda (requiere aprobación)",
        consequential: true,
        parameters: { type: "object", properties: { scopes: strArray } },
        run: async ({ scopes }) => {
          const flow = await oauth.startFlow({
            scopes: scopes?.length ? scopes : Object.values(GOOGLE_SCOPES),
          });
          flow.waitForTokens().catch(() => {});
          return `Abre esta URL en tu navegador para autorizar (válida 5 minutos):\n${flow.url}\nAl terminar, Gmail/Calendar/Drive quedan conectados con refresco automático.`;
        },
      },
      {
        name: "google_oauth_disconnect",
        description: "Borra los tokens OAuth de Google de la bóveda (requiere aprobación)",
        consequential: true,
        parameters: { type: "object", properties: {} },
        run: async () =>
          (await oauth.disconnect()) ? "Tokens OAuth de Google borrados" : "No había tokens OAuth guardados",
      },
      {
        name: "mail_folders",
        description: "Lista carpetas IMAP",
        parameters: { type: "object", properties: {} },
        run: async () => (await withImap(c => c.listFolders())).join("\n") || "(sin carpetas)",
      },
      {
        name: "mail_search",
        description: "Busca mensajes IMAP y devuelve cabeceras (folder, criteria IMAP, limit)",
        parameters: { type: "object", properties: { folder: str, criteria: str, limit: num } },
        run: async ({ folder = "INBOX", criteria = "ALL", limit = 20 }) =>
          wrapExternal(
            `imap://${folder}`,
            await withImap(async c => c.fetchHeaders(folder, await c.search(folder, criteria, limit))),
          ).wrapped,
      },
      {
        name: "mail_read",
        description: "Lee el cuerpo de un mensaje IMAP por id",
        parameters: { type: "object", properties: { folder: str, id: num }, required: ["id"] },
        run: async ({ folder = "INBOX", id }) =>
          wrapExternal(`imap://${folder}/${id}`, await withImap(c => c.fetchBody(folder, id))).wrapped,
      },
      {
        name: "mail_read_full",
        description: "Lee un mensaje IMAP parseando MIME: cabeceras, hilo (Message-ID), texto y adjuntos",
        parameters: { type: "object", properties: { folder: str, id: num }, required: ["id"] },
        run: async ({ folder = "INBOX", id }) => {
          const parsed = await withImap(c => c.fetchParsed(folder, id));
          const att = parsed.attachments.length
            ? `\nAdjuntos: ${parsed.attachments.map(a => `${a.filename} (${a.contentType})`).join(", ")}`
            : "";
          return wrapExternal(
            `imap://${folder}/${id}`,
            `De: ${parsed.from}\nAsunto: ${parsed.subject}\nMessage-ID: ${parsed.messageId ?? ""}${att}\n\n${parsed.text}`,
          ).wrapped;
        },
      },
      {
        name: "mail_send",
        description:
          "Envía correo por SMTP, con cc/html/adjuntos/hilo opcionales (requiere aprobación; idempotencyKey evita duplicados)",
        consequential: true,
        parameters: {
          type: "object",
          properties: {
            to: str, subject: str, body: str, cc: str, html: str,
            attachments: attachmentsParam, inReplyTo: str, references: strArray, ...idem,
          },
          required: ["to", "subject", "body"],
        },
        run: async ({ idempotencyKey, ...msg }) =>
          once(idempotencyKey, `mail_send a ${msg.to}`, async () =>
            smtpSend(await mailConfigFromEnv(deps.vault), msg),
          ),
      },
      {
        name: "mail_draft",
        description: "Guarda un borrador IMAP (APPEND a Drafts) sin enviarlo (requiere aprobación)",
        consequential: true,
        parameters: {
          type: "object",
          properties: {
            to: str, subject: str, body: str, cc: str, html: str, folder: str,
            attachments: attachmentsParam, inReplyTo: str, references: strArray, ...idem,
          },
          required: ["to", "subject", "body"],
        },
        run: async ({ idempotencyKey, folder = "Drafts", ...msg }) =>
          once(idempotencyKey, `mail_draft a ${msg.to}`, async () => {
            const cfg = await mailConfigFromEnv(deps.vault);
            const raw = buildMessage({
              from: cfg.user, to: msg.to, cc: msg.cc, subject: msg.subject,
              text: msg.body, html: msg.html, attachments: msg.attachments,
              inReplyTo: msg.inReplyTo, references: msg.references,
            });
            return withImap(c => c.appendDraft(raw, folder));
          }),
      },
      {
        name: "gmail_list",
        description: "Lista mensajes de Gmail (query opcional estilo Gmail)",
        parameters: { type: "object", properties: { query: str, limit: num } },
        run: async ({ query = "", limit = 10 }) =>
          wrapExternal("gmail", await gmail.list(query, limit)).wrapped,
      },
      {
        name: "gmail_read",
        description: "Lee un mensaje de Gmail por id (con Message-ID y adjuntos)",
        parameters: { type: "object", properties: { id: str }, required: ["id"] },
        run: async ({ id }) => wrapExternal(`gmail://${id}`, await gmail.read(id)).wrapped,
      },
      {
        name: "gmail_send",
        description:
          "Envía correo vía Gmail API, con cc/html/adjuntos/hilo opcionales (requiere aprobación; idempotencyKey evita duplicados)",
        consequential: true,
        parameters: {
          type: "object",
          properties: {
            to: str, subject: str, body: str, cc: str, html: str,
            attachments: attachmentsParam, inReplyTo: str, references: strArray,
            threadId: str, ...idem,
          },
          required: ["to", "subject", "body"],
        },
        run: async ({ idempotencyKey, to, subject, body, ...opts }) =>
          once(idempotencyKey, `gmail_send a ${to}`, () => gmail.send(to, subject, body, opts)),
      },
      {
        name: "gmail_draft",
        description: "Crea un borrador en Gmail sin enviarlo (requiere aprobación)",
        consequential: true,
        parameters: {
          type: "object",
          properties: {
            to: str, subject: str, body: str, cc: str, html: str,
            attachments: attachmentsParam, inReplyTo: str, references: strArray,
            threadId: str, ...idem,
          },
          required: ["to", "subject", "body"],
        },
        run: async ({ idempotencyKey, to, subject, body, ...opts }) =>
          once(idempotencyKey, `gmail_draft a ${to}`, () => gmail.createDraft(to, subject, body, opts)),
      },
      {
        name: "gmail_drafts",
        description: "Lista borradores de Gmail",
        parameters: { type: "object", properties: { limit: num } },
        run: async ({ limit = 10 }) => gmail.listDrafts(limit),
      },
      {
        name: "calendar_list",
        description: "Lista próximos eventos de Google Calendar",
        parameters: { type: "object", properties: { calendarId: str, limit: num } },
        run: async ({ calendarId = "primary", limit = 10 }) => gcal.listEvents(calendarId, limit),
      },
      {
        name: "calendar_create",
        description: "Crea un evento en Google Calendar (requiere aprobación)",
        consequential: true,
        parameters: {
          type: "object",
          properties: {
            calendarId: str, summary: str, start: str, end: str,
            description: str, location: str, ...idem,
          },
          required: ["summary", "start", "end"],
        },
        run: async ({ idempotencyKey, calendarId = "primary", ...event }) =>
          once(idempotencyKey, `calendar_create ${event.summary}`, () =>
            gcal.createEvent(calendarId, event),
          ),
      },
      {
        name: "drive_list",
        description: "Lista archivos de Google Drive (query estilo Drive opcional)",
        parameters: { type: "object", properties: { query: str, limit: num } },
        run: async ({ query = "", limit = 20 }) =>
          wrapExternal("drive", await drive.listFiles(query, limit)).wrapped,
      },
      {
        name: "drive_read",
        description: "Lee un archivo de Drive por id (Docs se exportan a texto)",
        parameters: { type: "object", properties: { id: str }, required: ["id"] },
        run: async ({ id }) => wrapExternal(`drive://${id}`, await drive.readFile(id)).wrapped,
      },
      {
        name: "drive_create_file",
        description: "Sube un archivo de texto a Drive (requiere aprobación)",
        consequential: true,
        parameters: {
          type: "object",
          properties: { name: str, content: str, mimeType: str, folderId: str, ...idem },
          required: ["name", "content"],
        },
        run: async ({ idempotencyKey, name, content, mimeType, folderId }) =>
          once(idempotencyKey, `drive_create_file ${name}`, () =>
            drive.createFile(name, content, mimeType, folderId),
          ),
      },
      {
        name: "drive_delete_file",
        description: "Borra un archivo de Drive por id (requiere aprobación)",
        consequential: true,
        parameters: { type: "object", properties: { id: str, ...idem }, required: ["id"] },
        run: async ({ idempotencyKey, id }) =>
          once(idempotencyKey, `drive_delete_file ${id}`, () => drive.deleteFile(id)),
      },
      {
        name: "docs_read",
        description: "Lee un Google Doc por id como texto",
        parameters: { type: "object", properties: { id: str }, required: ["id"] },
        run: async ({ id }) => wrapExternal(`docs://${id}`, await drive.readDoc(id)).wrapped,
      },
      {
        name: "docs_create",
        description: "Crea un Google Doc con título y texto opcional (requiere aprobación)",
        consequential: true,
        parameters: { type: "object", properties: { title: str, text: str, ...idem }, required: ["title"] },
        run: async ({ idempotencyKey, title, text = "" }) =>
          once(idempotencyKey, `docs_create ${title}`, () => drive.createDoc(title, text)),
      },
      {
        name: "github_repos",
        description: "Lista repos de GitHub del usuario",
        parameters: { type: "object", properties: { limit: num } },
        run: async ({ limit = 20 }) => github.listRepos(limit),
      },
      {
        name: "github_issues",
        description: "Lista issues abiertos de un repo (owner/repo)",
        parameters: { type: "object", properties: { repo: str, limit: num }, required: ["repo"] },
        run: async ({ repo, limit = 20 }) => github.listIssues(repo, limit),
      },
      {
        name: "github_pulls",
        description: "Lista PRs abiertos de un repo",
        parameters: { type: "object", properties: { repo: str, limit: num }, required: ["repo"] },
        run: async ({ repo, limit = 20 }) => github.listPulls(repo, limit),
      },
      {
        name: "github_commits",
        description: "Lista commits recientes de un repo",
        parameters: { type: "object", properties: { repo: str, limit: num }, required: ["repo"] },
        run: async ({ repo, limit = 10 }) => github.listCommits(repo, limit),
      },
      {
        name: "github_read_file",
        description: "Lee un archivo de un repo de GitHub",
        parameters: { type: "object", properties: { repo: str, path: str }, required: ["repo", "path"] },
        run: async ({ repo, path }) =>
          wrapExternal(`github://${repo}/${path}`, await github.readFile(repo, path)).wrapped,
      },
      {
        name: "github_push_file",
        description: "Sube/actualiza un archivo en un repo (requiere aprobación)",
        consequential: true,
        parameters: {
          type: "object",
          properties: { repo: str, path: str, content: str, message: str, ...idem },
          required: ["repo", "path", "content", "message"],
        },
        run: async ({ idempotencyKey, repo, path, content, message }) =>
          once(idempotencyKey, `github_push_file ${repo}/${path}`, () =>
            github.pushFile(repo, path, content, message),
          ),
      },
      {
        name: "github_create_issue",
        description: "Crea un issue en un repo (requiere aprobación)",
        consequential: true,
        parameters: {
          type: "object",
          properties: { repo: str, title: str, body: str, ...idem },
          required: ["repo", "title", "body"],
        },
        run: async ({ idempotencyKey, repo, title, body }) =>
          once(idempotencyKey, `github_create_issue ${repo}`, () =>
            github.createIssue(repo, title, body),
          ),
      },
      {
        name: "telegram_me",
        description: "Identidad del bot de Telegram configurado",
        parameters: { type: "object", properties: {} },
        run: async () => telegram.getMe(),
      },
      {
        name: "telegram_updates",
        description: "Mensajes recientes recibidos por el bot de Telegram",
        parameters: { type: "object", properties: { offset: num, limit: num } },
        run: async ({ offset, limit = 20 }) =>
          wrapExternal("telegram", await telegram.getUpdates(offset, limit)).wrapped,
      },
      {
        name: "telegram_send",
        description: "Envía un mensaje de Telegram a un chat (requiere aprobación)",
        consequential: true,
        parameters: { type: "object", properties: { chatId: str, text: str, ...idem }, required: ["chatId", "text"] },
        run: async ({ idempotencyKey, chatId, text }) =>
          once(idempotencyKey, `telegram_send a ${chatId}`, () => telegram.sendMessage(chatId, text)),
      },
      {
        name: "telegram_send_photo",
        description: "Envía una foto por URL a un chat de Telegram (requiere aprobación)",
        consequential: true,
        parameters: {
          type: "object",
          properties: { chatId: str, photoUrl: str, caption: str, ...idem },
          required: ["chatId", "photoUrl"],
        },
        run: async ({ idempotencyKey, chatId, photoUrl, caption }) =>
          once(idempotencyKey, `telegram_send_photo a ${chatId}`, () =>
            telegram.sendPhoto(chatId, photoUrl, caption),
          ),
      },
      {
        name: "meta_page_info",
        description: "Datos de una Página de Facebook por id",
        parameters: { type: "object", properties: { pageId: str }, required: ["pageId"] },
        run: async ({ pageId }) => meta.pageInfo(pageId),
      },
      {
        name: "meta_page_posts",
        description: "Publicaciones recientes de una Página de Facebook",
        parameters: { type: "object", properties: { pageId: str, limit: num }, required: ["pageId"] },
        run: async ({ pageId, limit = 10 }) =>
          wrapExternal(`facebook://${pageId}`, await meta.pagePosts(pageId, limit)).wrapped,
      },
      {
        name: "meta_publish_post",
        description: "Publica en una Página de Facebook (requiere aprobación)",
        consequential: true,
        parameters: {
          type: "object",
          properties: { pageId: str, message: str, link: str, ...idem },
          required: ["pageId", "message"],
        },
        run: async ({ idempotencyKey, pageId, message, link }) =>
          once(idempotencyKey, `meta_publish_post ${pageId}`, () =>
            meta.publishPagePost(pageId, message, link),
          ),
      },
      {
        name: "meta_ig_profile",
        description: "Perfil de una cuenta de Instagram (id de usuario IG)",
        parameters: { type: "object", properties: { igUserId: str }, required: ["igUserId"] },
        run: async ({ igUserId }) => meta.igProfile(igUserId),
      },
      {
        name: "meta_ig_media",
        description: "Publicaciones recientes de Instagram",
        parameters: { type: "object", properties: { igUserId: str, limit: num }, required: ["igUserId"] },
        run: async ({ igUserId, limit = 10 }) =>
          wrapExternal(`instagram://${igUserId}`, await meta.igMedia(igUserId, limit)).wrapped,
      },
      {
        name: "meta_publish_ig",
        description: "Publica una foto en Instagram por URL (requiere aprobación)",
        consequential: true,
        parameters: {
          type: "object",
          properties: { igUserId: str, imageUrl: str, caption: str, ...idem },
          required: ["igUserId", "imageUrl"],
        },
        run: async ({ idempotencyKey, igUserId, imageUrl, caption }) =>
          once(idempotencyKey, `meta_publish_ig ${igUserId}`, () =>
            meta.publishIgPhoto(igUserId, imageUrl, caption),
          ),
      },
      {
        name: "places_search",
        description: "Busca lugares/negocios por texto (p. ej. 'cafeterías en Colima')",
        parameters: { type: "object", properties: { query: str, limit: num }, required: ["query"] },
        run: async ({ query, limit = 10 }) =>
          wrapExternal("places", await places.searchText(query, limit)).wrapped,
      },
      {
        name: "places_details",
        description: "Detalle de un lugar por place_id (teléfono, web, horario)",
        parameters: { type: "object", properties: { placeId: str }, required: ["placeId"] },
        run: async ({ placeId }) =>
          wrapExternal(`places://${placeId}`, await places.details(placeId)).wrapped,
      },
    ],
  };
}

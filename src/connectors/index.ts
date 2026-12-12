// Registro diferido de conectores (capa 1): correo IMAP/SMTP, Gmail,
// Google Calendar y GitHub. Lecturas libres; escrituras tras la compuerta
// de aprobación (consequential). Todo contenido de correo llega etiquetado
// como externo (anti-inyección, capa 4).
import type { Namespace } from "../tools.ts";
import type { FetchFn } from "../web.ts";
import { wrapExternal } from "../security/injection.ts";
import type { Vault } from "../security/vault.ts";
import { ImapClient, mailConfigFromEnv, smtpSend } from "./mail.ts";
import { GmailClient, GoogleCalendarClient } from "./google.ts";
import { GitHubClient } from "./github.ts";

export interface ConnectorDeps {
  fetchFn?: FetchFn;
  vault?: Vault;
}

export async function connectorStatus(deps: ConnectorDeps = {}): Promise<string> {
  const cfg = await mailConfigFromEnv(deps.vault);
  const has = (v?: string) => (v ? "configurado" : "sin configurar");
  return [
    `correo IMAP (${cfg.imapHost ?? "-"}): ${has(cfg.imapHost && cfg.user && cfg.password ? "x" : undefined)}`,
    `correo SMTP (${cfg.smtpHost ?? "-"}): ${has(cfg.smtpHost && cfg.user && cfg.password ? "x" : undefined)}`,
    `Gmail API: ${has(process.env.AGENT_GMAIL_TOKEN)} (o bóveda gmail_token)`,
    `Google Calendar API: ${has(process.env.AGENT_GCAL_TOKEN)} (o bóveda gcal_token)`,
    `GitHub REST: ${has(process.env.AGENT_GITHUB_TOKEN)} (o bóveda github_token)`,
  ].join("\n");
}

const str = { type: "string" } as const;
const num = { type: "number" } as const;

export function connectorsNamespace(deps: ConnectorDeps = {}): Namespace {
  const gmail = new GmailClient(deps.fetchFn, undefined, deps.vault);
  const gcal = new GoogleCalendarClient(deps.fetchFn, undefined, deps.vault);
  const github = new GitHubClient(deps.fetchFn, undefined, deps.vault);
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
    description: "Conectores: correo IMAP/SMTP, Gmail, Google Calendar, GitHub",
    tools: [
      {
        name: "connectors_status",
        description: "Estado de configuración de cada conector (sin revelar secretos)",
        parameters: { type: "object", properties: {} },
        run: async () => connectorStatus(deps),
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
        parameters: {
          type: "object",
          properties: { folder: str, criteria: str, limit: num },
        },
        run: async ({ folder = "INBOX", criteria = "ALL", limit = 20 }) =>
          wrapExternal(
            `imap://${folder}`,
            await withImap(async c =>
              c.fetchHeaders(folder, await c.search(folder, criteria, limit)),
            ),
          ).wrapped,
      },
      {
        name: "mail_read",
        description: "Lee el cuerpo de un mensaje IMAP por id",
        parameters: {
          type: "object",
          properties: { folder: str, id: num },
          required: ["id"],
        },
        run: async ({ folder = "INBOX", id }) =>
          wrapExternal(`imap://${folder}/${id}`, await withImap(c => c.fetchBody(folder, id)))
            .wrapped,
      },
      {
        name: "mail_send",
        description: "Envía correo por SMTP (requiere aprobación)",
        consequential: true,
        parameters: {
          type: "object",
          properties: { to: str, subject: str, body: str },
          required: ["to", "subject", "body"],
        },
        run: async ({ to, subject, body }) =>
          smtpSend(await mailConfigFromEnv(deps.vault), { to, subject, body }),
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
        description: "Lee un mensaje de Gmail por id",
        parameters: { type: "object", properties: { id: str }, required: ["id"] },
        run: async ({ id }) => wrapExternal(`gmail://${id}`, await gmail.read(id)).wrapped,
      },
      {
        name: "gmail_send",
        description: "Envía correo vía Gmail API (requiere aprobación)",
        consequential: true,
        parameters: {
          type: "object",
          properties: { to: str, subject: str, body: str },
          required: ["to", "subject", "body"],
        },
        run: async ({ to, subject, body }) => gmail.send(to, subject, body),
      },
      {
        name: "calendar_list",
        description: "Lista próximos eventos de Google Calendar",
        parameters: { type: "object", properties: { calendarId: str, limit: num } },
        run: async ({ calendarId = "primary", limit = 10 }) =>
          gcal.listEvents(calendarId, limit),
      },
      {
        name: "calendar_create",
        description: "Crea un evento en Google Calendar (requiere aprobación)",
        consequential: true,
        parameters: {
          type: "object",
          properties: {
            calendarId: str,
            summary: str,
            start: str,
            end: str,
            description: str,
            location: str,
          },
          required: ["summary", "start", "end"],
        },
        run: async ({ calendarId = "primary", ...event }) => gcal.createEvent(calendarId, event),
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
        parameters: {
          type: "object",
          properties: { repo: str, path: str },
          required: ["repo", "path"],
        },
        run: async ({ repo, path }) =>
          wrapExternal(`github://${repo}/${path}`, await github.readFile(repo, path)).wrapped,
      },
      {
        name: "github_push_file",
        description: "Sube/actualiza un archivo en un repo (requiere aprobación)",
        consequential: true,
        parameters: {
          type: "object",
          properties: { repo: str, path: str, content: str, message: str },
          required: ["repo", "path", "content", "message"],
        },
        run: async ({ repo, path, content, message }) =>
          github.pushFile(repo, path, content, message),
      },
      {
        name: "github_create_issue",
        description: "Crea un issue en un repo (requiere aprobación)",
        consequential: true,
        parameters: {
          type: "object",
          properties: { repo: str, title: str, body: str },
          required: ["repo", "title", "body"],
        },
        run: async ({ repo, title, body }) => github.createIssue(repo, title, body),
      },
    ],
  };
}

// Pruebas capa 1 (conectores) con servidores mock locales.
// Correr con AGENT_HOME temporal.
import { createServer } from "node:net";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { HOME } from "./tools.ts";

let failures = 0;
function check(name: string, ok: boolean) {
  console.log(`${ok ? "✓" : "✗"} ${name}`);
  if (!ok) failures++;
}

await mkdir(HOME, { recursive: true });
await writeFile(join(HOME, "MEMORY.md"), "# Memoria\n");

// --- Mock IMAP ---
const imapServer = createServer(socket => {
  socket.write("* OK IMAP mock listo\r\n");
  let buf = "";
  socket.on("data", chunk => {
    buf += chunk.toString();
    let idx;
    while ((idx = buf.indexOf("\r\n")) >= 0) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const [tag, cmd] = line.split(" ");
      if (cmd === "LOGIN") socket.write(`${tag} OK LOGIN completado\r\n`);
      else if (cmd === "LIST") {
        socket.write('* LIST (\\HasNoChildren) "/" "INBOX"\r\n');
        socket.write(`${tag} OK LIST completado\r\n`);
      } else if (cmd === "SELECT") socket.write(`${tag} OK [READ-WRITE] SELECT completado\r\n`);
      else if (cmd === "SEARCH") {
        socket.write("* SEARCH 1 2\r\n");
        socket.write(`${tag} OK SEARCH completado\r\n`);
      } else if (cmd === "FETCH" && line.includes("HEADER")) {
        socket.write("* 1 FETCH (BODY[HEADER.FIELDS (FROM SUBJECT DATE)] {60}\r\n");
        socket.write("From: ana@ejemplo.mx\r\nSubject: Hola Hector\r\nDate: hoy\r\n)\r\n");
        socket.write(`${tag} OK FETCH completado\r\n`);
      } else if (cmd === "FETCH") {
        socket.write("* 1 FETCH (BODY[TEXT] {30}\r\n");
        socket.write("Cuerpo del mensaje de prueba\r\n)\r\n");
        socket.write(`${tag} OK FETCH completado\r\n`);
      } else if (cmd === "LOGOUT") {
        socket.write("* BYE adios\r\n");
        socket.write(`${tag} OK LOGOUT completado\r\n`);
      } else socket.write(`${tag} OK\r\n`);
    }
  });
});
await new Promise<void>(r => imapServer.listen(0, r));
const imapPort = (imapServer.address() as any).port;

// --- Mock SMTP ---
let smtpData = "";
const smtpServer = createServer(socket => {
  socket.write("220 smtp.mock ESMTP\r\n");
  let buf = "";
  let state: "cmd" | "user" | "pass" | "data" = "cmd";
  socket.on("data", chunk => {
    buf += chunk.toString();
    let idx;
    while ((idx = buf.indexOf("\r\n")) >= 0) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      if (state === "data") {
        smtpData += line + "\n";
        if (line === ".") { state = "cmd"; socket.write("250 OK mensaje encolado\r\n"); }
        continue;
      }
      if (state === "user") { state = "pass"; socket.write("334 UGFzc3dvcmQ6\r\n"); continue; }
      if (state === "pass") { state = "cmd"; socket.write("235 Autenticado\r\n"); continue; }
      if (line.startsWith("EHLO")) socket.write("250-smtp.mock\r\n250 AUTH LOGIN\r\n");
      else if (line === "AUTH LOGIN") { state = "user"; socket.write("334 VXNlcm5hbWU6\r\n"); }
      else if (line.startsWith("MAIL FROM")) socket.write("250 OK\r\n");
      else if (line.startsWith("RCPT TO")) socket.write("250 OK\r\n");
      else if (line === "DATA") { state = "data"; socket.write("354 Termina con un punto\r\n"); }
      else if (line === "QUIT") socket.write("221 Bye\r\n");
      else socket.write("250 OK\r\n");
    }
  });
});
await new Promise<void>(r => smtpServer.listen(0, r));
const smtpPort = (smtpServer.address() as any).port;

// --- Mock HTTP para Gmail / Calendar / GitHub ---
const httpMock = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    const auth = req.headers.get("authorization") ?? "";
    if (!auth.startsWith("Bearer ")) return new Response("sin token", { status: 401 });
    if (url.pathname === "/gmail/users/me/messages" && req.method === "GET") {
      return Response.json({ messages: [{ id: "m1" }] });
    }
    if (url.pathname === "/gmail/users/me/messages/m1") {
      return Response.json({
        snippet: "resumen",
        payload: {
          headers: [
            { name: "From", value: "ana@ejemplo.mx" },
            { name: "Subject", value: "Hola" },
            { name: "Date", value: "hoy" },
          ],
          mimeType: "text/plain",
          body: { data: Buffer.from("Cuerpo gmail de prueba").toString("base64url") },
        },
      });
    }
    if (url.pathname === "/gmail/users/me/messages/send") {
      return Response.json({ id: "sent1" });
    }
    if (url.pathname.startsWith("/gcal/calendars/") && req.method === "GET") {
      return Response.json({
        items: [
          {
            id: "ev1",
            summary: "Junta Bodesa",
            start: { dateTime: "2026-12-13T10:00:00-06:00" },
            end: { dateTime: "2026-12-13T11:00:00-06:00" },
          },
        ],
      });
    }
    if (url.pathname.startsWith("/gcal/calendars/") && req.method === "POST") {
      return Response.json({ id: "ev-nuevo" });
    }
    if (url.pathname === "/gh/user/repos") {
      return Response.json([{ full_name: "hdiaz16/agente-muse", private: true, description: "prototipo" }]);
    }
    if (url.pathname === "/gh/repos/hdiaz16/agente-muse/issues" && req.method === "GET") {
      return Response.json([{ number: 1, title: "Primera tarea", user: { login: "hdiaz16" } }]);
    }
    if (url.pathname === "/gh/repos/hdiaz16/agente-muse/issues" && req.method === "POST") {
      return Response.json({ number: 2, html_url: "https://github.com/x/2" });
    }
    if (url.pathname === "/gh/repos/hdiaz16/agente-muse/pulls") return Response.json([]);
    if (url.pathname === "/gh/repos/hdiaz16/agente-muse/commits") {
      return Response.json([{ sha: "abcdef123456", commit: { message: "commit de prueba" } }]);
    }
    if (url.pathname.startsWith("/gh/repos/hdiaz16/agente-muse/contents/")) {
      if (req.method === "GET") {
        return Response.json({ sha: "sha1", content: Buffer.from("contenido repo").toString("base64") });
      }
      return Response.json({ commit: { sha: "1234567abc" } });
    }
    return new Response("no", { status: 404 });
  },
});

process.env.AGENT_IMAP_HOST = "127.0.0.1";
process.env.AGENT_IMAP_PORT = String(imapPort);
process.env.AGENT_SMTP_HOST = "127.0.0.1";
process.env.AGENT_SMTP_PORT = String(smtpPort);
process.env.AGENT_MAIL_USER = "hector@ejemplo.mx";
process.env.AGENT_MAIL_PASSWORD = "clave-mock";
process.env.AGENT_MAIL_SECURE = "0";
process.env.AGENT_GMAIL_API_URL = `http://localhost:${httpMock.port}/gmail`;
process.env.AGENT_GCAL_API_URL = `http://localhost:${httpMock.port}/gcal`;
process.env.AGENT_GITHUB_API_URL = `http://localhost:${httpMock.port}/gh`;
process.env.AGENT_GMAIL_TOKEN = "token-gmail-mock";
process.env.AGENT_GCAL_TOKEN = "token-gcal-mock";
process.env.AGENT_GITHUB_TOKEN = "token-github-mock";

const { connectorsNamespace, connectorStatus } = await import("./connectors/index.ts");
const ns = connectorsNamespace();
const tool = (name: string) => ns.tools.find(t => t.name === name)!;

check("estado de conectores sin secretos", (await connectorStatus()).includes("configurado") && !(await connectorStatus()).includes("token-"));
check("IMAP carpetas", (await tool("mail_folders").run({})).includes("INBOX"));
const search = await tool("mail_search").run({});
check("IMAP búsqueda con cabeceras etiquetada", search.includes("Hola Hector") && search.includes("EXTERNAL CONTENT"));
check("IMAP lectura de cuerpo", (await tool("mail_read").run({ id: 1 })).includes("Cuerpo del mensaje"));
check("SMTP envío es consecuencial", tool("mail_send").consequential === true);
check("SMTP envío mock", (await tool("mail_send").run({ to: "ana@ejemplo.mx", subject: "Prueba", body: "Hola desde el agente" })).includes("encolado") && smtpData.includes("Hola desde el agente"));
check("Gmail lista", (await tool("gmail_list").run({})).includes("ana@ejemplo.mx"));
check("Gmail lectura", (await tool("gmail_read").run({ id: "m1" })).includes("Cuerpo gmail"));
check("Gmail envío es consecuencial", tool("gmail_send").consequential === true);
check("Gmail envío mock", (await tool("gmail_send").run({ to: "a@b.mx", subject: "s", body: "b" })).includes("sent1"));
check("Calendar lista", (await tool("calendar_list").run({})).includes("Junta Bodesa"));
check("Calendar crear es consecuencial", tool("calendar_create").consequential === true);
check("Calendar crear mock", (await tool("calendar_create").run({ summary: "X", start: "2026-12-13T10:00:00", end: "2026-12-13T11:00:00" })).includes("ev-nuevo"));
check("GitHub repos", (await tool("github_repos").run({})).includes("hdiaz16/agente-muse"));
check("GitHub issues", (await tool("github_issues").run({ repo: "hdiaz16/agente-muse" })).includes("Primera tarea"));
check("GitHub commits", (await tool("github_commits").run({ repo: "hdiaz16/agente-muse" })).includes("abcdef1"));
check("GitHub leer archivo", (await tool("github_read_file").run({ repo: "hdiaz16/agente-muse", path: "README.md" })).includes("contenido repo"));
check("GitHub push es consecuencial", tool("github_push_file").consequential === true);
check("GitHub push mock", (await tool("github_push_file").run({ repo: "hdiaz16/agente-muse", path: "x.txt", content: "hola", message: "m" })).includes("1234567"));

imapServer.close();
smtpServer.close();
httpMock.stop(true);
console.log(failures === 0 ? "\nCAPA 1: TODAS LAS PRUEBAS PASARON" : `\nCAPA 1: ${failures} FALLOS`);
process.exit(failures === 0 ? 0 : 1);

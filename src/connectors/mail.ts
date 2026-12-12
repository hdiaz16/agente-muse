// Correo genérico IMAP/SMTP sin dependencias (capa 1), sobre sockets
// net/tls. Configuración por entorno; la clave puede venir de la bóveda.
// Implementación mínima y honesta: LOGIN, LIST, SEARCH, FETCH de cabeceras
// y cuerpo de texto; SMTP con AUTH LOGIN y STARTTLS opcional.
import { connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { resolveSecret, type Vault } from "../security/vault.ts";
import { registerSecretValue } from "../security/redact.ts";
import { buildMessage, parseMessage, type Attachment, type ParsedMail } from "./mime.ts";

export interface MailConfig {
  imapHost?: string;
  imapPort: number;
  smtpHost?: string;
  smtpPort: number;
  user?: string;
  password?: string;
  secure: boolean; // TLS directo (993/465); false = plano/STARTTLS (143/587)
}

export async function mailConfigFromEnv(v?: Vault): Promise<MailConfig> {
  const password = await resolveSecret("mail_password", "AGENT_MAIL_PASSWORD", v);
  registerSecretValue(password);
  return {
    imapHost: process.env.AGENT_IMAP_HOST,
    imapPort: Number(process.env.AGENT_IMAP_PORT ?? 993),
    smtpHost: process.env.AGENT_SMTP_HOST,
    smtpPort: Number(process.env.AGENT_SMTP_PORT ?? 465),
    user: process.env.AGENT_MAIL_USER,
    password,
    secure: process.env.AGENT_MAIL_SECURE !== "0",
  };
}

function openSocket(host: string, port: number, secure: boolean): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = secure
      ? tlsConnect({ host, port, servername: host }, () => resolve(socket as Socket))
      : netConnect({ host, port }, () => resolve(socket));
    socket.once("error", reject);
    socket.setTimeout(15_000, () => socket.destroy(new Error("timeout de correo")));
  });
}

// Lector de líneas con cola: suficiente para IMAP/SMTP de texto.
class LineReader {
  private buffer = "";
  private waiters: ((line: string) => void)[] = [];
  private lines: string[] = [];
  constructor(socket: Socket) {
    socket.on("data", chunk => {
      this.buffer += chunk.toString("utf8");
      let idx;
      while ((idx = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, idx).replace(/\r$/, "");
        this.buffer = this.buffer.slice(idx + 1);
        const waiter = this.waiters.shift();
        if (waiter) waiter(line);
        else this.lines.push(line);
      }
    });
  }
  next(): Promise<string> {
    const line = this.lines.shift();
    if (line !== undefined) return Promise.resolve(line);
    return new Promise(resolve => this.waiters.push(resolve));
  }
}

const quote = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

export class ImapClient {
  private seq = 0;
  private constructor(
    private socket: Socket,
    private reader: LineReader,
  ) {}

  static async connect(cfg: MailConfig): Promise<ImapClient> {
    if (!cfg.imapHost || !cfg.user || !cfg.password) {
      throw new Error("Correo IMAP sin configurar (AGENT_IMAP_HOST, AGENT_MAIL_USER, clave)");
    }
    const socket = await openSocket(cfg.imapHost, cfg.imapPort, cfg.secure);
    const client = new ImapClient(socket, new LineReader(socket));
    const greeting = await client.reader.next();
    if (!greeting.startsWith("* OK")) throw new Error(`IMAP: saludo inesperado: ${greeting}`);
    await client.command(`LOGIN ${quote(cfg.user)} ${quote(cfg.password)}`);
    return client;
  }

  // Envía un comando con etiqueta y recoge líneas hasta la respuesta final.
  async command(cmd: string): Promise<string[]> {
    const tag = `a${++this.seq}`;
    this.socket.write(`${tag} ${cmd}\r\n`);
    const lines: string[] = [];
    while (true) {
      const line = await this.reader.next();
      if (line.startsWith(`${tag} `)) {
        if (!line.startsWith(`${tag} OK`)) throw new Error(`IMAP ${cmd.split(" ")[0]}: ${line}`);
        return lines;
      }
      lines.push(line);
    }
  }

  async listFolders(): Promise<string[]> {
    const lines = await this.command('LIST "" "*"');
    return lines
      .map(l => l.match(/"([^"]+)"\s*$/)?.[1] ?? l.match(/\s(\S+)\s*$/)?.[1] ?? "")
      .filter(Boolean);
  }

  async search(folder: string, criteria = "ALL", limit = 20): Promise<number[]> {
    await this.command(`SELECT ${quote(folder)}`);
    const lines = await this.command(`SEARCH ${criteria}`);
    const ids = lines
      .filter(l => l.startsWith("* SEARCH"))
      .flatMap(l => l.replace("* SEARCH", "").trim().split(/\s+/).filter(Boolean).map(Number));
    return ids.slice(-limit);
  }

  async fetchHeaders(folder: string, ids: number[]): Promise<string> {
    if (!ids.length) return "(sin mensajes)";
    await this.command(`SELECT ${quote(folder)}`);
    const lines = await this.command(
      `FETCH ${ids.join(",")} (BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE)])`,
    );
    return lines.filter(l => /^(From|Subject|Date):/i.test(l) || l.startsWith("* ")).join("\n");
  }

  async fetchBody(folder: string, id: number): Promise<string> {
    await this.command(`SELECT ${quote(folder)}`);
    const lines = await this.command(`FETCH ${id} (BODY.PEEK[TEXT])`);
    return lines.filter(l => !l.startsWith("* ") && l !== ")").join("\n");
  }

  // Mensaje crudo completo (RFC 5322) para parsear MIME/hilos/adjuntos.
  async fetchRaw(folder: string, id: number): Promise<string> {
    await this.command(`SELECT ${quote(folder)}`);
    const lines = await this.command(`FETCH ${id} (BODY.PEEK[])`);
    return lines.filter(l => !l.startsWith("* ") && l !== ")").join("\r\n");
  }

  async fetchParsed(folder: string, id: number): Promise<ParsedMail> {
    return parseMessage(await this.fetchRaw(folder, id));
  }

  // Guarda un borrador con APPEND (literal IMAP). Escritura: aprobación.
  async appendDraft(rawMessage: string, folder = "Drafts"): Promise<string> {
    const tag = `a${++this.seq}`;
    const bytes = Buffer.byteLength(rawMessage, "utf8");
    this.socket.write(`${tag} APPEND ${quote(folder)} (\\Draft) {${bytes}}\r\n`);
    const cont = await this.reader.next();
    if (!cont.startsWith("+")) throw new Error(`IMAP APPEND: ${cont}`);
    this.socket.write(rawMessage.endsWith("\r\n") ? rawMessage : rawMessage + "\r\n");
    while (true) {
      const line = await this.reader.next();
      if (line.startsWith(`${tag} `)) {
        if (!line.startsWith(`${tag} OK`)) throw new Error(`IMAP APPEND: ${line}`);
        return `Borrador guardado en ${folder} (${bytes} bytes)`;
      }
    }
  }

  async close(): Promise<void> {
    await this.command("LOGOUT").catch(() => {});
    this.socket.end();
  }
}

export interface SmtpMessage {
  to: string;
  subject: string;
  body: string;
  cc?: string;
  html?: string;
  attachments?: Attachment[];
  inReplyTo?: string;
  references?: string[];
}

export async function smtpSend(cfg: MailConfig, msg: SmtpMessage): Promise<string> {
  if (!cfg.smtpHost || !cfg.user || !cfg.password) {
    throw new Error("Correo SMTP sin configurar (AGENT_SMTP_HOST, AGENT_MAIL_USER, clave)");
  }
  const socket = await openSocket(cfg.smtpHost, cfg.smtpPort, cfg.secure);
  const reader = new LineReader(socket);
  const expect = async (codes: number[], step: string) => {
    let line = await reader.next();
    while (/^\d{3}-/.test(line)) line = await reader.next(); // multilínea
    const code = Number(line.slice(0, 3));
    if (!codes.includes(code)) throw new Error(`SMTP ${step}: ${line}`);
    return line;
  };
  const send = (line: string) => socket.write(line + "\r\n");
  try {
    await expect([220], "saludo");
    send("EHLO agente-personal");
    await expect([250], "EHLO");
    send("AUTH LOGIN");
    await expect([334], "AUTH");
    send(Buffer.from(cfg.user).toString("base64"));
    await expect([334], "usuario");
    send(Buffer.from(cfg.password).toString("base64"));
    await expect([235], "clave");
    send(`MAIL FROM:<${cfg.user}>`);
    await expect([250], "MAIL FROM");
    send(`RCPT TO:<${msg.to}>`);
    await expect([250, 251], "RCPT TO");
    if (msg.cc) {
      send(`RCPT TO:<${msg.cc}>`);
      await expect([250, 251], "RCPT TO cc");
    }
    send("DATA");
    await expect([354], "DATA");
    // MIME completo (alternative/adjuntos/hilos); texto ASCII queda legible.
    const mime = buildMessage({
      from: cfg.user,
      to: msg.to,
      cc: msg.cc,
      subject: msg.subject,
      text: msg.body,
      html: msg.html,
      attachments: msg.attachments,
      inReplyTo: msg.inReplyTo,
      references: msg.references,
    });
    send(mime.replace(/^\./gm, "..") + ".");
    const queued = await expect([250], "envío");
    send("QUIT");
    return `Correo enviado a ${msg.to}: ${queued}`;
  } finally {
    socket.end();
  }
}

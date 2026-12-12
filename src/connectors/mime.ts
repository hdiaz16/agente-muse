// MIME completo sin dependencias (ronda B): construir y parsear
// multipart/mixed y multipart/alternative, adjuntos base64, hilos
// (Message-ID / In-Reply-To / References) y cabeceras RFC 2047.
// Lo usan SMTP, IMAP (borradores/lectura cruda) y Gmail (raw/drafts).
import { randomBytes } from "node:crypto";

export interface Attachment {
  filename: string;
  contentType?: string;
  contentBase64: string; // contenido ya en base64
}

export interface OutgoingMail {
  from?: string;
  to: string;
  cc?: string;
  subject: string;
  text: string;
  html?: string;
  attachments?: Attachment[];
  inReplyTo?: string; // Message-ID del mensaje respondido
  references?: string[]; // cadena de Message-IDs del hilo
  messageId?: string; // si no, se genera
  date?: Date;
}

const CRLF = "\r\n";

export function newMessageId(domain = "agente-personal"): string {
  return `<${Date.now().toString(36)}.${randomBytes(8).toString("hex")}@${domain}>`;
}

// Cabecera con texto no ASCII -> encoded-word RFC 2047 (UTF-8/base64).
export function encodeHeader(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value)) return value;
  return `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

export function decodeHeader(value: string): string {
  return value.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_m, charset, enc, data) => {
    try {
      if (enc.toUpperCase() === "B") {
        return Buffer.from(data, "base64").toString(charset.toLowerCase().includes("8859") ? "latin1" : "utf8");
      }
      const bytes = data
        .replace(/_/g, " ")
        .replace(/=([0-9A-Fa-f]{2})/g, (_x: string, hex: string) => String.fromCharCode(parseInt(hex, 16)));
      return Buffer.from(bytes, "latin1").toString("utf8");
    } catch {
      return data;
    }
  });
}

// Quoted-printable para cuerpos de texto: ASCII legible tal cual,
// el resto =XX por byte UTF-8, líneas <= 76 con soft-break.
export function encodeQuotedPrintable(text: string): string {
  const bytes = Buffer.from(text.replace(/\r\n/g, "\n"), "utf8");
  let out = "";
  let lineLen = 0;
  const push = (token: string) => {
    if (lineLen + token.length > 75) {
      out += "=" + CRLF;
      lineLen = 0;
    }
    out += token;
    lineLen += token.length;
  };
  for (const b of bytes) {
    if (b === 0x0a) {
      out += CRLF;
      lineLen = 0;
    } else if ((b >= 0x21 && b <= 0x7e && b !== 0x3d) || b === 0x20 || b === 0x09) {
      push(String.fromCharCode(b));
    } else {
      push("=" + b.toString(16).toUpperCase().padStart(2, "0"));
    }
  }
  return out;
}

export function decodeQuotedPrintable(text: string): string {
  const clean = text.replace(/=\r?\n/g, "");
  const bytes: number[] = [];
  for (let i = 0; i < clean.length; i++) {
    if (clean[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(clean.slice(i + 1, i + 3))) {
      bytes.push(parseInt(clean.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(...Buffer.from(clean[i], "utf8"));
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

const wrap76 = (b64: string) => b64.replace(/(.{76})/g, "$1" + CRLF).replace(/\r\n$/, "");

function textPart(contentType: string, body: string): string {
  return [
    `Content-Type: ${contentType}; charset=utf-8`,
    "Content-Transfer-Encoding: quoted-printable",
    "",
    encodeQuotedPrintable(body),
  ].join(CRLF);
}

function boundary(tag: string): string {
  return `----=_agente_${tag}_${randomBytes(12).toString("hex")}`;
}

// Construye el mensaje RFC 5322 completo (con CRLF).
export function buildMessage(mail: OutgoingMail): string {
  const headers: [string, string][] = [];
  if (mail.from) headers.push(["From", mail.from]);
  headers.push(["To", mail.to]);
  if (mail.cc) headers.push(["Cc", mail.cc]);
  headers.push(["Subject", encodeHeader(mail.subject)]);
  headers.push(["Date", (mail.date ?? new Date()).toUTCString().replace("GMT", "+0000")]);
  headers.push(["Message-ID", mail.messageId ?? newMessageId()]);
  if (mail.inReplyTo) headers.push(["In-Reply-To", mail.inReplyTo]);
  const refs = [...(mail.references ?? []), ...(mail.inReplyTo ? [mail.inReplyTo] : [])];
  const uniqueRefs = [...new Set(refs)];
  if (uniqueRefs.length) headers.push(["References", uniqueRefs.join(" ")]);
  headers.push(["MIME-Version", "1.0"]);

  // Cuerpo: texto solo, o alternative texto+html.
  let body: string;
  let bodyType: string;
  if (mail.html) {
    const b = boundary("alt");
    bodyType = `multipart/alternative; boundary="${b}"`;
    body = [
      `--${b}`,
      textPart("text/plain", mail.text),
      `--${b}`,
      textPart("text/html", mail.html),
      `--${b}--`,
      "",
    ].join(CRLF);
  } else {
    bodyType = "text/plain; charset=utf-8";
    body = encodeQuotedPrintable(mail.text);
  }

  const attachments = mail.attachments ?? [];
  if (!attachments.length) {
    headers.push(["Content-Type", bodyType]);
    if (!mail.html) headers.push(["Content-Transfer-Encoding", "quoted-printable"]);
    return headers.map(([k, v]) => `${k}: ${v}`).join(CRLF) + CRLF + CRLF + body + CRLF;
  }

  const b = boundary("mix");
  headers.push(["Content-Type", `multipart/mixed; boundary="${b}"`]);
  const parts: string[] = [
    `--${b}`,
    `Content-Type: ${bodyType}`,
    ...(mail.html ? [] : ["Content-Transfer-Encoding: quoted-printable"]),
    "",
    body,
  ];
  for (const att of attachments) {
    parts.push(
      `--${b}`,
      `Content-Type: ${att.contentType ?? "application/octet-stream"}; name="${att.filename.replace(/"/g, "")}"`,
      "Content-Transfer-Encoding: base64",
      `Content-Disposition: attachment; filename="${att.filename.replace(/"/g, "")}"`,
      "",
      wrap76(att.contentBase64.replace(/\s+/g, "")),
    );
  }
  parts.push(`--${b}--`, "");
  return headers.map(([k, v]) => `${k}: ${v}`).join(CRLF) + CRLF + CRLF + parts.join(CRLF);
}

// ---------------------------------------------------------------------------
// Parseo
// ---------------------------------------------------------------------------

export interface MimePart {
  headers: Record<string, string>; // claves en minúscula, valor decodificado
  contentType: string;
  filename?: string;
  text?: string; // si es parte de texto decodificada
  contentBase64?: string; // si es adjunto/binario
  parts?: MimePart[]; // si es multipart
}

export interface ParsedMail {
  headers: Record<string, string>;
  subject: string;
  from: string;
  to: string;
  messageId?: string;
  inReplyTo?: string;
  references: string[];
  text: string; // mejor texto plano encontrado
  html?: string;
  attachments: { filename: string; contentType: string; contentBase64: string }[];
  root: MimePart;
}

function parseHeaders(block: string): Record<string, string> {
  const headers: Record<string, string> = {};
  let current: string | null = null;
  for (const line of block.split(/\r?\n/)) {
    if (/^[ \t]/.test(line) && current) {
      headers[current] += " " + line.trim(); // unfolding
      continue;
    }
    const idx = line.indexOf(":");
    if (idx < 0) continue;
    current = line.slice(0, idx).trim().toLowerCase();
    headers[current] = line.slice(idx + 1).trim();
  }
  for (const k of Object.keys(headers)) headers[k] = decodeHeader(headers[k]);
  return headers;
}

function splitHeadBody(raw: string): [string, string] {
  const m = raw.match(/\r?\n\r?\n/);
  if (!m || m.index === undefined) return [raw, ""];
  return [raw.slice(0, m.index), raw.slice(m.index + m[0].length)];
}

function paramOf(headerValue: string | undefined, param: string): string | undefined {
  if (!headerValue) return undefined;
  const m = headerValue.match(new RegExp(`${param}\\s*=\\s*(?:"([^"]+)"|([^;\\s]+))`, "i"));
  return m?.[1] ?? m?.[2];
}

function parsePart(raw: string): MimePart {
  const [head, body] = splitHeadBody(raw.replace(/^\r?\n/, ""));
  const headers = parseHeaders(head);
  const contentType = (headers["content-type"] ?? "text/plain").split(";")[0].trim().toLowerCase();
  const filename =
    paramOf(headers["content-disposition"], "filename") ?? paramOf(headers["content-type"], "name");
  const part: MimePart = { headers, contentType, filename };

  if (contentType.startsWith("multipart/")) {
    const b = paramOf(headers["content-type"], "boundary");
    part.parts = [];
    if (b) {
      const segments = body.split(`--${b}`);
      // segments[0] = preámbulo; el último empieza con "--" (cierre).
      for (const seg of segments.slice(1)) {
        if (seg.startsWith("--")) break;
        part.parts.push(parsePart(seg.replace(/^\r?\n/, "").replace(/\r?\n$/, "")));
      }
    }
    return part;
  }

  const encoding = (headers["content-transfer-encoding"] ?? "").toLowerCase();
  const isText = contentType.startsWith("text/") && !filename;
  if (encoding === "base64") {
    const b64 = body.replace(/\s+/g, "");
    if (isText) part.text = Buffer.from(b64, "base64").toString("utf8");
    else part.contentBase64 = b64;
  } else if (encoding === "quoted-printable") {
    if (isText) part.text = decodeQuotedPrintable(body.replace(/\r?\n$/, ""));
    else part.contentBase64 = Buffer.from(decodeQuotedPrintable(body), "utf8").toString("base64");
  } else {
    if (isText) part.text = body.replace(/\r?\n$/, "");
    else part.contentBase64 = Buffer.from(body, "utf8").toString("base64");
  }
  return part;
}

export function parseMessage(raw: string): ParsedMail {
  const root = parsePart(raw);
  const h = root.headers;
  let text = "";
  let html: string | undefined;
  const attachments: ParsedMail["attachments"] = [];
  const walk = (p: MimePart) => {
    if (p.parts) return p.parts.forEach(walk);
    if (p.filename || p.contentBase64 !== undefined) {
      attachments.push({
        filename: p.filename ?? "adjunto",
        contentType: p.contentType,
        contentBase64: p.contentBase64 ?? "",
      });
    } else if (p.contentType === "text/html" && p.text !== undefined) {
      html ??= p.text;
    } else if (p.contentType === "text/plain" && p.text !== undefined) {
      if (!text) text = p.text;
    }
  };
  walk(root);
  if (!text && html) text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return {
    headers: h,
    subject: h["subject"] ?? "",
    from: h["from"] ?? "",
    to: h["to"] ?? "",
    messageId: h["message-id"],
    inReplyTo: h["in-reply-to"],
    references: (h["references"] ?? "").split(/\s+/).filter(Boolean),
    text,
    html,
    attachments,
    root,
  };
}

// Cabeceras para responder en hilo a un mensaje parseado.
export function replyHeaders(original: ParsedMail, subjectPrefix = "Re: "): {
  subject: string;
  inReplyTo?: string;
  references: string[];
} {
  const subject = /^re:/i.test(original.subject) ? original.subject : subjectPrefix + original.subject;
  return {
    subject,
    inReplyTo: original.messageId,
    references: [...original.references, ...(original.messageId ? [original.messageId] : [])],
  };
}

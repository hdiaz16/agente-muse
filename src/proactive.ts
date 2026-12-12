import { readFile, writeFile, mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { HOME } from "./tools.ts";

// Proactividad: prepara ítems candidatos desde la memoria (pendientes),
// verifica frescura (siguen en memoria), deduplica contra lo ya avisado,
// respeta el horario de PROACTIVE_PREFERENCES.md y registra cada decisión
// con motivo en home/proactive-log.json. Sin nada que amerite: silencio.
export interface ProactiveItem {
  key: string;
  text: string;
}
export interface Decision {
  key: string;
  send: boolean;
  reason: string;
  at: string;
}
interface ProactiveLog {
  notified: { key: string; at: string }[];
  decisions: Decision[];
}

const keyOf = (text: string) =>
  createHash("sha256").update(text.toLowerCase().trim()).digest("hex").slice(0, 16);

export async function quietWindow(): Promise<{ from: number; to: number }> {
  const prefs = await readFile(join(HOME, "PROACTIVE_PREFERENCES.md"), "utf8").catch(() => "");
  const m = prefs.match(/(\d{1,2}):(\d{2})\s*[–—-]\s*(\d{1,2}):(\d{2})/);
  if (!m) return { from: 6.5, to: 21.5 };
  return {
    from: Number(m[1]) + Number(m[2]) / 60,
    to: Number(m[3]) + Number(m[4]) / 60,
  };
}

export function withinWindow(now: Date, window: { from: number; to: number }): boolean {
  const local = new Date(now.toLocaleString("en-US", { timeZone: "America/Mexico_City" }));
  const hour = local.getHours() + local.getMinutes() / 60;
  return hour >= window.from && hour <= window.to;
}

// Candidatos: líneas de memoria que suenan a pendiente abierto.
export async function prepareCandidates(): Promise<ProactiveItem[]> {
  const memory = await readFile(join(HOME, "MEMORY.md"), "utf8").catch(() => "");
  return memory
    .split("\n")
    .map(l => l.replace(/^-\s*/, "").trim())
    .filter(l => /pendiente|recordar|recordatorio|vence|mañana/i.test(l))
    .filter(l => !/cerrado|completado|hecho/i.test(l))
    .map(text => ({ key: keyOf(text), text }));
}

async function loadLog(file: string): Promise<ProactiveLog> {
  const raw = await readFile(file, "utf8").catch(() => '{"notified":[],"decisions":[]}');
  return JSON.parse(raw);
}

export async function runProactiveCheck(
  now = new Date(),
  logFile = join(HOME, "proactive-log.json"),
): Promise<{ toSend: ProactiveItem[]; decisions: Decision[] }> {
  const [candidates, window, log] = await Promise.all([
    prepareCandidates(),
    quietWindow(),
    loadLog(logFile),
  ]);
  const memoryNow = await readFile(join(HOME, "MEMORY.md"), "utf8").catch(() => "");
  const alreadyNotified = new Set(log.notified.map(n => n.key));
  const inWindow = withinWindow(now, window);

  const toSend: ProactiveItem[] = [];
  const decisions: Decision[] = [];
  for (const item of candidates) {
    let decision: Decision;
    if (!memoryNow.includes(item.text)) {
      decision = { key: item.key, send: false, reason: "unconfirmed: ya no está en memoria", at: now.toISOString() };
    } else if (alreadyNotified.has(item.key)) {
      decision = { key: item.key, send: false, reason: "already_handled: ya avisado", at: now.toISOString() };
    } else if (!inWindow) {
      decision = { key: item.key, send: false, reason: "preferences: fuera de horario", at: now.toISOString() };
    } else {
      decision = { key: item.key, send: true, reason: "requested: pendiente abierto", at: now.toISOString() };
      toSend.push(item);
      log.notified.push({ key: item.key, at: now.toISOString() });
    }
    decisions.push(decision);
    log.decisions.push(decision);
  }

  await mkdir(dirname(logFile), { recursive: true });
  await writeFile(logFile, JSON.stringify(log, null, 2));
  return { toSend, decisions };
}

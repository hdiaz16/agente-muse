// Permisos finos por acción, destino y monto (capa 4), con alcances
// (una vez / sesión / permanente) y registro de auditoría en disco.
//
// Ronda E — herencia de permisos: un motor hijo (sub-agente) nace con un
// TECHO (ceiling) que es la intersección entre lo que pide y lo que el
// padre ya tiene concedido. Nunca puede auto-permitir, concederse reglas
// ni persistir reglas más allá de ese techo; todo intento de escalada se
// deniega y queda auditado. El motor raíz (sin techo) se comporta igual
// que siempre: allow con regla vigente, ask sin ella.
import { readFile, writeFile, mkdir, appendFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { HOME, type Namespace } from "../tools.ts";
import { redactSecrets } from "./redact.ts";

export type Scope = "once" | "session" | "permanent";
export type Decision = "allow" | "deny" | "ask";

export interface PermissionRule {
  action: string; // nombre de herramienta o prefijo con *
  destination?: string; // host o destinatario; * = cualquiera
  maxAmount?: number; // monto máximo permitido sin preguntar
  scope: Scope;
  grantedAt: string;
}

export interface AuditEntry {
  at: string;
  action: string;
  destination?: string;
  amount?: number;
  decision: Decision | "approved" | "rejected";
  detail?: string;
}

function matches(pattern: string, value: string): boolean {
  if (pattern === "*") return true;
  if (pattern.endsWith("*")) return value.startsWith(pattern.slice(0, -1));
  return pattern === value;
}

// ¿El patrón techo cubre TODO lo que cubre el patrón pedido? Un literal
// solo cubre a sí mismo; un prefijo con * cubre literales y patrones cuyo
// prefijo empieza con él ("mail_*" cubre "mail_send" y "mail_s*", pero
// "mail_send" no cubre "mail_*": pedir el comodín sería escalar).
export function patternCovers(ceiling: string, requested: string): boolean {
  if (ceiling === "*") return true;
  if (ceiling.endsWith("*")) {
    const prefix = ceiling.slice(0, -1);
    const requestedPrefix = requested.endsWith("*")
      ? requested.slice(0, -1)
      : requested;
    return requestedPrefix.startsWith(prefix);
  }
  return ceiling === requested;
}

export type PermissionRuleInput = Omit<PermissionRule, "grantedAt" | "scope"> & {
  scope?: Scope;
};

// Una regla pedida está dentro del techo si alguna regla del techo la
// cubre por completo: acción, destino y monto. Pedir "cualquier destino"
// cuando el techo limita el destino, o "sin límite de monto" cuando el
// techo pone tope, es escalada y queda fuera.
export function ruleWithinCeiling(
  rule: PermissionRuleInput,
  ceiling: PermissionRule[],
): boolean {
  return ceiling.some(
    c =>
      patternCovers(c.action, rule.action) &&
      (!c.destination ||
        c.destination === "*" ||
        (rule.destination !== undefined &&
          patternCovers(c.destination, rule.destination))) &&
      (c.maxAmount === undefined ||
        (rule.maxAmount !== undefined && rule.maxAmount <= c.maxAmount)),
  );
}

// Intersección pura: separa lo concedible de lo que sería escalada.
export function intersectRules(
  requested: PermissionRuleInput[],
  ceiling: PermissionRule[],
): { granted: PermissionRuleInput[]; denied: PermissionRuleInput[] } {
  const granted: PermissionRuleInput[] = [];
  const denied: PermissionRuleInput[] = [];
  for (const rule of requested) {
    (ruleWithinCeiling(rule, ceiling) ? granted : denied).push(rule);
  }
  return { granted, denied };
}

export interface PermissionEngineOptions {
  // Techo heredado (motor hijo). null/undefined = raíz, sin techo.
  ceiling?: PermissionRule[] | null;
  label?: string; // quién es este motor, para la auditoría
}

export class PermissionEngine {
  private rules: PermissionRule[] = [];
  private sessionRules: PermissionRule[] = [];
  private ceiling: PermissionRule[] | null;
  readonly label: string;
  constructor(
    private rulesFile = join(HOME, "permissions.json"),
    private auditFile = join(HOME, "audit.log"),
    options: PermissionEngineOptions = {},
  ) {
    this.ceiling = options.ceiling ? [...options.ceiling] : null;
    this.label = options.label ?? (this.ceiling ? "sub-agente" : "principal");
  }

  get isChild(): boolean {
    return this.ceiling !== null;
  }

  ceilingRules(): PermissionRule[] {
    return this.ceiling ? [...this.ceiling] : [];
  }

  async load(): Promise<void> {
    const raw = await readFile(this.rulesFile, "utf8").catch(() => '{"rules":[]}');
    this.rules = (JSON.parse(raw).rules ?? []).filter(
      (r: PermissionRule) => r.scope === "permanent",
    );
    // Defensa en profundidad: ni siquiera un permissions.json editado a
    // mano puede dar a un hijo reglas fuera de su techo.
    if (this.ceiling) {
      this.rules = this.rules.filter(r => ruleWithinCeiling(r, this.ceiling!));
    }
  }

  private async save(): Promise<void> {
    await mkdir(dirname(this.rulesFile), { recursive: true });
    await writeFile(
      this.rulesFile,
      JSON.stringify({ rules: this.rules }, null, 2),
    );
  }

  // Devuelve false si la concesión fue denegada por escalada (hijo
  // pidiendo más que su techo). Antes devolvía void: compatible.
  async grant(rule: Omit<PermissionRule, "grantedAt">): Promise<boolean> {
    if (this.ceiling && !ruleWithinCeiling(rule, this.ceiling)) {
      await this.audit({
        action: "permission_escalation",
        destination: rule.destination,
        amount: rule.maxAmount,
        decision: "deny",
        detail: `${this.label} intentó concederse ${rule.action} fuera de su techo heredado`,
      }).catch(() => {});
      return false;
    }
    // Un hijo jamás persiste reglas: "permanent" se degrada a sesión,
    // porque sobrevivir a su propia vida también sería escalar en el tiempo.
    const scope: Scope =
      this.ceiling && rule.scope === "permanent" ? "session" : rule.scope;
    const full = { ...rule, scope, grantedAt: new Date().toISOString() };
    if (scope === "permanent") {
      this.rules.push(full);
      await this.save();
    } else if (scope === "session") {
      this.sessionRules.push(full);
    }
    // "once" no se guarda: lo consume la aprobación inmediata.
    return true;
  }

  // ¿Una petición concreta (acción/destino/monto) cabe en el techo?
  requestWithinCeiling(action: string, destination?: string, amount?: number): boolean {
    if (!this.ceiling) return true;
    return this.ceiling.some(c => {
      if (!matches(c.action, action)) return false;
      if (c.destination && c.destination !== "*") {
        if (!destination || !matches(c.destination, destination)) return false;
      }
      if (c.maxAmount !== undefined && (amount === undefined || amount > c.maxAmount)) {
        return false;
      }
      return true;
    });
  }

  decide(action: string, destination?: string, amount?: number): Decision {
    // Hijo fuera de su techo: deny (no ask). Quien monte la aprobación
    // debe tratar deny como denegado sin preguntar; delegate.ts ya lo hace.
    if (this.ceiling && !this.requestWithinCeiling(action, destination, amount)) {
      return "deny";
    }
    for (const rule of [...this.sessionRules, ...this.rules]) {
      // Defensa en profundidad: una regla del hijo fuera del techo
      // (p. ej. inyectada en memoria) nunca auto-permite.
      if (this.ceiling && !ruleWithinCeiling(rule, this.ceiling)) continue;
      if (!matches(rule.action, action)) continue;
      if (rule.destination && destination && !matches(rule.destination, destination)) continue;
      if (rule.destination && !destination) continue;
      if (rule.maxAmount !== undefined && (amount === undefined || amount > rule.maxAmount)) {
        continue; // monto mayor al permitido: preguntar
      }
      return "allow";
    }
    return "ask";
  }

  // Deriva el motor de un sub-agente: intersección entre lo pedido (o,
  // si no pide nada, las reglas actuales del padre) y lo que el padre
  // tiene. Lo que exceda se deniega y se audita; el techo del hijo es
  // exactamente lo concedido, así que un nieto hereda de ahí y la cadena
  // solo puede estrecharse. Comparte el archivo de auditoría del padre.
  async deriveChild(
    requested?: PermissionRuleInput[],
    label = "sub-agente",
  ): Promise<PermissionEngine> {
    const parentCeiling = this.ceiling ?? this.listRules();
    const wanted: PermissionRuleInput[] =
      requested ??
      this.listRules().map(({ grantedAt: _g, scope: _s, ...rest }) => rest);
    const { granted, denied } = intersectRules(wanted, parentCeiling);
    for (const rule of denied) {
      await this.audit({
        action: "permission_escalation",
        destination: rule.destination,
        amount: rule.maxAmount,
        decision: "deny",
        detail: `${label} pidió ${rule.action} fuera del alcance de ${this.label}; denegado en la herencia`,
      }).catch(() => {});
    }
    const grantedAt = new Date().toISOString();
    const childRules: PermissionRule[] = granted.map(r => ({
      ...r,
      scope: "session" as Scope, // lo heredado vive lo que vive el hijo
      grantedAt,
    }));
    const child = new PermissionEngine(this.rulesFile, this.auditFile, {
      ceiling: childRules,
      label,
    });
    child.sessionRules = [...childRules];
    return child;
  }

  async audit(entry: Omit<AuditEntry, "at">): Promise<void> {
    const line = JSON.stringify({
      at: new Date().toISOString(),
      ...entry,
      // Ronda E: el destino también se redacta (una URL con token en la
      // ruta/query no debe quedar en la auditoría).
      destination: entry.destination
        ? redactSecrets(entry.destination).slice(0, 200)
        : undefined,
      detail: entry.detail ? redactSecrets(entry.detail).slice(0, 300) : undefined,
    });
    await mkdir(dirname(this.auditFile), { recursive: true });
    await appendFile(this.auditFile, line + "\n");
  }

  async recentAudit(limit = 20): Promise<AuditEntry[]> {
    const raw = await readFile(this.auditFile, "utf8").catch(() => "");
    return raw
      .split("\n")
      .filter(Boolean)
      .slice(-limit)
      .map(l => JSON.parse(l));
  }

  listRules(): PermissionRule[] {
    return [...this.sessionRules, ...this.rules];
  }
}

export const permissions = new PermissionEngine();

// Extrae destino y monto de los argumentos típicos de una herramienta.
export function destinationOf(args: Record<string, unknown>): string | undefined {
  const raw = (args.url ?? args.to ?? args.destination ?? args.repo ?? args.host) as
    | string
    | undefined;
  if (!raw) return undefined;
  try {
    return new URL(raw).hostname;
  } catch {
    return String(raw);
  }
}
export function amountOf(args: Record<string, unknown>): number | undefined {
  const raw = args.amount ?? args.monto ?? args.price ?? args.total;
  return typeof raw === "number" ? raw : undefined;
}

export function securityNamespace(engine: PermissionEngine = permissions): Namespace {
  return {
    name: "security",
    description: "Permisos y auditoría: reglas vigentes y registro de acciones",
    tools: [
      {
        name: "permissions_list",
        description: "Lista las reglas de permiso vigentes (acción, destino, monto, alcance)",
        parameters: { type: "object", properties: {} },
        run: async () => {
          const rules = engine.listRules();
          return rules.length
            ? rules
                .map(
                  r =>
                    `${r.action} → ${r.destination ?? "*"}${r.maxAmount !== undefined ? ` hasta ${r.maxAmount}` : ""} (${r.scope})`,
                )
                .join("\n")
            : "(sin reglas; toda acción consecuencial pide aprobación)";
        },
      },
      {
        name: "audit_recent",
        description: "Muestra las últimas entradas del registro de auditoría",
        parameters: {
          type: "object",
          properties: { limit: { type: "number" } },
        },
        run: async ({ limit }) => {
          const entries = await engine.recentAudit(limit ?? 20);
          return entries.length
            ? entries
                .map(e => `${e.at} ${e.action} ${e.destination ?? ""} → ${e.decision}`)
                .join("\n")
            : "(auditoría vacía)";
        },
      },
    ],
  };
}

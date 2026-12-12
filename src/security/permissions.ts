// Permisos finos por acción, destino y monto (capa 4), con alcances
// (una vez / sesión / permanente) y registro de auditoría en disco.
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

export class PermissionEngine {
  private rules: PermissionRule[] = [];
  private sessionRules: PermissionRule[] = [];
  constructor(
    private rulesFile = join(HOME, "permissions.json"),
    private auditFile = join(HOME, "audit.log"),
  ) {}

  async load(): Promise<void> {
    const raw = await readFile(this.rulesFile, "utf8").catch(() => '{"rules":[]}');
    this.rules = (JSON.parse(raw).rules ?? []).filter(
      (r: PermissionRule) => r.scope === "permanent",
    );
  }

  private async save(): Promise<void> {
    await mkdir(dirname(this.rulesFile), { recursive: true });
    await writeFile(
      this.rulesFile,
      JSON.stringify({ rules: this.rules }, null, 2),
    );
  }

  async grant(rule: Omit<PermissionRule, "grantedAt">): Promise<void> {
    const full = { ...rule, grantedAt: new Date().toISOString() };
    if (rule.scope === "permanent") {
      this.rules.push(full);
      await this.save();
    } else if (rule.scope === "session") {
      this.sessionRules.push(full);
    }
    // "once" no se guarda: lo consume la aprobación inmediata.
  }

  decide(action: string, destination?: string, amount?: number): Decision {
    for (const rule of [...this.sessionRules, ...this.rules]) {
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

  async audit(entry: Omit<AuditEntry, "at">): Promise<void> {
    const line = JSON.stringify({
      at: new Date().toISOString(),
      ...entry,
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

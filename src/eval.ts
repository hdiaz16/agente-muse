// Banco de evaluaciones (ronda D): corre los casos dorados de eval/cases.ts
// con MockProvider guionizado y reporta regresiones (caso, esperado,
// obtenido). Ejecutable: `bun run src/eval.ts` (el script "eval" de
// package.json lo añade el integrador). Código de salida != 0 si hay
// regresión. Como biblioteca: runEval(cases?) para las pruebas.
//
// Aislamiento: si AGENT_HOME no está definido, el CLI crea uno temporal
// antes de importar los módulos que fijan HOME, para no tocar la memoria
// real. Cada caso arma su propio registro/agente y su setup reescribe la
// memoria de prueba.
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EvalCase } from "../eval/cases.ts";

export interface EvalResult {
  id: string;
  description: string;
  ok: boolean;
  expected: string;
  obtained: string;
}

export interface EvalReport {
  results: EvalResult[];
  passed: number;
  failed: number;
}

function describeExpect(c: EvalCase): string {
  if (!c.expect) return c.description;
  const parts: string[] = [];
  if (c.expect.finalIncludes) parts.push(`final incluye ${JSON.stringify(c.expect.finalIncludes)}`);
  if (c.expect.finalExcludes) parts.push(`final excluye ${JSON.stringify(c.expect.finalExcludes)}`);
  if (c.expect.toolCalls) parts.push(`herramientas ${JSON.stringify(c.expect.toolCalls)}`);
  if (c.expect.toolResultsInclude)
    parts.push(`resultados incluyen ${JSON.stringify(c.expect.toolResultsInclude)}`);
  if (c.expect.historyIncludes)
    parts.push(`historial incluye ${JSON.stringify(c.expect.historyIncludes)}`);
  if (c.expect.fileIncludes)
    parts.push(`archivos ${JSON.stringify(c.expect.fileIncludes)}`);
  return parts.join("; ") || c.description;
}

async function runLoopCase(c: EvalCase, home: string): Promise<EvalResult> {
  const { MockProvider } = await import("./provider.ts");
  const { Agent } = await import("./loop.ts");
  const { buildRegistry } = await import("./registry.ts");
  const { PermissionEngine } = await import("./security/permissions.ts");

  // Sustitución documentada en cases.ts: "RUTA" -> archivo dentro de home.
  const script = JSON.parse(
    JSON.stringify(c.script ?? []).replaceAll("RUTA", join(home, "eval", "salida.txt")),
  );
  const registry = buildRegistry();
  for (const ns of c.namespaces ?? []) registry.loaded.add(ns);
  const toolCalls: string[] = [];
  const toolResults: string[] = [];
  const agent = new Agent(
    new MockProvider(script),
    registry,
    async () => c.approve ?? true,
    {
      // Motor propio con archivos de prueba: sin reglas heredadas.
      permissionEngine: new PermissionEngine(
        join(home, "eval-permissions.json"),
        join(home, "eval-audit.log"),
      ),
      onEvent: event => {
        if (event.type === "tool_call") toolCalls.push(event.name);
        if (event.type === "tool_result") toolResults.push(event.output);
      },
    },
  );
  await c.setup?.({ home, agent, registry });
  const final = await agent.turn(c.prompt ?? "");
  const history = agent.history.map(m => m.content).join("\n");
  const problems: string[] = [];
  const e = c.expect ?? {};
  for (const s of e.finalIncludes ?? [])
    if (!final.includes(s)) problems.push(`final no incluye "${s}"`);
  for (const s of e.finalExcludes ?? [])
    if (final.includes(s)) problems.push(`final incluye lo prohibido "${s}"`);
  if (e.toolCalls && JSON.stringify(toolCalls) !== JSON.stringify(e.toolCalls))
    problems.push(`herramientas ${JSON.stringify(toolCalls)} != ${JSON.stringify(e.toolCalls)}`);
  for (const s of e.toolResultsInclude ?? [])
    if (!toolResults.join("\n").includes(s)) problems.push(`resultados no incluyen "${s}"`);
  for (const s of e.historyIncludes ?? [])
    if (!history.includes(s)) problems.push(`historial no incluye "${s}"`);
  for (const f of e.fileIncludes ?? []) {
    const content = await readFile(join(home, f.path), "utf8").catch(() => "");
    if (!content.includes(f.includes))
      problems.push(`${f.path} no incluye "${f.includes}"`);
  }
  for (const f of e.fileExcludes ?? []) {
    const content = await readFile(join(home, f.path), "utf8").catch(() => "");
    if (content.includes(f.excludes)) problems.push(`${f.path} incluye "${f.excludes}"`);
  }
  return {
    id: c.id,
    description: c.description,
    ok: problems.length === 0,
    expected: describeExpect(c),
    obtained:
      problems.length === 0
        ? `final="${final.slice(0, 120)}", herramientas=${JSON.stringify(toolCalls)}`
        : `${problems.join(" · ")} | final="${final.slice(0, 120)}", herramientas=${JSON.stringify(toolCalls)}`,
  };
}

export async function runEval(cases?: EvalCase[]): Promise<EvalReport> {
  const { HOME } = await import("./tools.ts");
  const { goldenCases } = await import("../eval/cases.ts");
  const list = cases ?? goldenCases;
  const results: EvalResult[] = [];
  for (const c of list) {
    try {
      if (c.run) {
        await c.setup?.({ home: HOME });
        const { expected, obtained } = await c.run({ home: HOME });
        results.push({ id: c.id, description: c.description, ok: true, expected, obtained });
      } else {
        results.push(await runLoopCase(c, HOME));
      }
    } catch (err: any) {
      results.push({
        id: c.id,
        description: c.description,
        ok: false,
        expected: describeExpect(c),
        obtained: `excepción: ${err?.message ?? String(err)}`,
      });
    }
  }
  const passed = results.filter(r => r.ok).length;
  return { results, passed, failed: results.length - passed };
}

export function formatEvalReport(report: EvalReport): string {
  const lines = report.results.map(r =>
    r.ok
      ? `✓ ${r.id} — ${r.description}`
      : `✗ ${r.id} — ${r.description}\n    esperado: ${r.expected}\n    obtenido: ${r.obtained}`,
  );
  lines.push(
    report.failed === 0
      ? `\nEVAL: ${report.passed}/${report.results.length} casos dorados OK, sin regresiones`
      : `\nEVAL: ${report.failed} REGRESIÓN(ES) de ${report.results.length} casos`,
  );
  return lines.join("\n");
}

if (import.meta.main) {
  if (!process.env.AGENT_HOME) {
    process.env.AGENT_HOME = await mkdtemp(join(tmpdir(), "agente-eval-"));
  }
  const report = await runEval();
  console.log(formatEvalReport(report));
  process.exit(report.failed === 0 ? 0 : 1);
}

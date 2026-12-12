import { Agent } from "./loop.ts";
import { MockProvider } from "./provider.ts";
import { defaultRegistry } from "./tools.ts";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

// Guion: el modelo pide guardar un recuerdo, luego ejecutar un comando
// (con aprobación), luego responde. Verifica loop + memoria + compuerta.
const provider = new MockProvider([
  {
    text: "",
    toolCalls: [
      { id: "1", name: "remember", args: { fact: "Prueba del prototipo: el loop funciona." } },
    ],
  },
  {
    text: "",
    toolCalls: [{ id: "2", name: "exec", args: { command: "echo hola-desde-el-agente" } }],
  },
  { text: "Listo: guardé el recuerdo y ejecuté el comando con tu aprobación.", toolCalls: [] },
]);

let approvals = 0;
const agent = new Agent(provider, defaultRegistry(), async () => {
  approvals++;
  return true;
});

const reply = await agent.turn("Guarda que el loop funciona y saluda desde la terminal");
console.log("Respuesta:", reply);
console.log("Aprobaciones pedidas:", approvals);

const memory = await readFile(join(import.meta.dir, "..", "home", "MEMORY.md"), "utf8");
console.log("Memoria contiene la prueba:", memory.includes("el loop funciona"));
console.log("Turnos en historial:", agent.history.length);

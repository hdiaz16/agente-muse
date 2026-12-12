import { createInterface } from "node:readline/promises";
import { OpenAICompatibleProvider, MockProvider } from "./provider.ts";
import { createApp } from "./app.ts";

// Configuración por entorno: cualquier API compatible con OpenAI.
//   AGENT_BASE_URL  p. ej. https://api.moonshot.ai/v1 | https://api.deepseek.com/v1
//   AGENT_API_KEY   tu llave
//   AGENT_MODEL     p. ej. kimi-k3.1-pro | deepseek-v4.1-flash
const { AGENT_BASE_URL, AGENT_API_KEY, AGENT_MODEL } = process.env;

const provider =
  AGENT_BASE_URL && AGENT_API_KEY && AGENT_MODEL
    ? new OpenAICompatibleProvider(AGENT_BASE_URL, AGENT_API_KEY, AGENT_MODEL)
    : new MockProvider([
        { text: "Modo mock: configura AGENT_BASE_URL, AGENT_API_KEY y AGENT_MODEL para usar un modelo real.", toolCalls: [] },
      ]);

const rl = createInterface({ input: process.stdin, output: process.stdout });

const app = await createApp({
  provider,
  approve: async call => {
    const answer = await rl.question(
      `\n⚠ Aprobación: ${call.name} ${JSON.stringify(call.args)}\n¿Permitir? (s/n) `,
    );
    return answer.trim().toLowerCase().startsWith("s");
  },
  onProactive: messages => messages.forEach(m => console.log(`\n🔔 ${m}`)),
});
app.startBackground();

console.log("Agente listo. Escribe tu mensaje (salir para terminar).\n");
while (true) {
  const input = await rl.question("Tú: ");
  if (["salir", "exit"].includes(input.trim().toLowerCase())) break;
  const reply = await app.agent.turn(input);
  console.log(`\nAgente: ${reply}\n`);

  // En CLI, si delegó trabajo, esperamos con aviso y lo integramos.
  if (app.agent.pendingDelegates > 0) {
    console.log("(esperando sub-agentes en fondo…)");
    await app.agent.waitForDelegates();
    const followUp = await app.agent.turn("Integra los resultados de fondo y resume.");
    console.log(`\nAgente: ${followUp}\n`);
  }
}
app.stopBackground();
rl.close();

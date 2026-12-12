// Redacción de secretos en salidas (capa 4): nada que parezca credencial
// llega al modelo, al usuario ni a los registros.
const PATTERNS: [RegExp, string][] = [
  [/\b(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g, "[secreto-redactado]"],
  [/(Bearer\s+)[A-Za-z0-9._~+/-]{12,}=*/gi, "$1[secreto-redactado]"],
  [/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|authorization)["'\s]*[:=]["'\s]*)[^\s"',}]{6,}/gi, "$1[secreto-redactado]"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}\b/g, "[jwt-redactado]"],
];

// Valores exactos conocidos (p. ej. cargados de la bóveda) también se tapan.
const knownValues = new Set<string>();
export function registerSecretValue(value: string | undefined): void {
  if (value && value.length >= 6) knownValues.add(value);
}

export function redactSecrets(text: string): string {
  let out = text;
  for (const value of knownValues) out = out.split(value).join("[secreto-redactado]");
  for (const [re, replacement] of PATTERNS) out = out.replace(re, replacement);
  return out;
}

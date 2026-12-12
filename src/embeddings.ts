// Embeddings locales sin API (ronda D): vectorización con hashing de
// n-gramas (palabras, bigramas y n-gramas de caracteres) + TF-IDF,
// expansión por conceptos/sinónimos en español, proyección aleatoria
// determinista como reducción ligera y SVD truncada (power iteration con
// deflación, estilo LSA) cuando el corpus lo permite. Similitud coseno e
// índice persistente en home/memory/embeddings-index.json.
//
// Honestidad: esto NO es un modelo neuronal. Encuentra sinónimos y
// paráfrasis simples por (a) diccionario de conceptos curado, (b) raíz
// ligera en español y (c) n-gramas de caracteres (cancelar/cancelación).
// No entiende semántica profunda; para eso están los embeddings por API
// (apiEmbeddings), que exigen clave y fallan claro sin ella, sin fingir.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { HOME } from "./tools.ts";
import { collectDocs, tokenize } from "./memory-auto.ts";
import type { RecallHit } from "./memory.ts";

// --- Normalización, raíz ligera y conceptos ------------------------------

const normalize = (text: string) =>
  text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "");

// Raíz ligera en español: quita sufijos frecuentes sin pretender ser un
// stemmer completo (Snowball). Suficiente para juntar variantes morfológicas.
export function stem(word: string): string {
  let w = normalize(word);
  if (w.length <= 4) return w;
  const suffixes = [
    "aciones", "acion", "ando", "iendo", "mente", "idades", "idad",
    "ados", "adas", "ado", "ada", "idos", "idas", "ido", "ida",
    "aron", "aban", "aria", "eria", "iria", "aste", "amos", "ais",
    "ar", "er", "ir", "es", "os", "as", "o", "a", "e", "s",
  ];
  for (const suf of suffixes) {
    if (w.length - suf.length >= 4 && w.endsWith(suf)) {
      w = w.slice(0, -suf.length);
      break;
    }
  }
  return w;
}

// Conceptos: términos que apuntan a la misma idea. La expansión añade un
// token `concept:<id>` compartido, así "coche" y "automóvil" se encuentran
// aunque no compartan letras. Diccionario curado y ampliable, no exhaustivo.
const CONCEPTS: Record<string, string[]> = {
  vehiculo: ["coche", "auto", "automovil", "carro", "vehiculo", "camioneta"],
  casa: ["casa", "hogar", "vivienda", "departamento", "depa"],
  trabajo: ["trabajo", "empleo", "laboral", "oficina", "chamba"],
  dinero: ["dinero", "plata", "ingresos", "ingreso", "sueldo", "salario", "lana"],
  comprar: ["comprar", "compra", "adquirir", "adquisicion"],
  vender: ["vender", "venta", "ventas"],
  nino: ["nino", "nina", "infantil", "menor", "hijo", "hija"],
  video: ["video", "clip", "grabacion", "reel", "short"],
  suscripcion: ["suscripcion", "membresia", "plan"],
  cancelar: ["cancelar", "cancelacion", "anular", "baja"],
  perro: ["perro", "can", "cachorro"],
  gato: ["gato", "felino", "gatito"],
  comida: ["comida", "alimento", "alimentos", "comer"],
  salud: ["salud", "medico", "doctor", "clinica", "hospital"],
  escuela: ["escuela", "colegio", "clases", "curso"],
  viaje: ["viaje", "viajar", "vacaciones", "vuelo"],
  telefono: ["telefono", "celular", "movil", "iphone", "android"],
  computadora: ["computadora", "ordenador", "pc", "laptop", "computo"],
  correo: ["correo", "email", "mail", "mensaje"],
  reunion: ["reunion", "junta", "llamada", "cita"],
  precio: ["precio", "costo", "cuesta", "tarifa"],
  oferta: ["oferta", "descuento", "promocion", "rebaja"],
  cliente: ["cliente", "clientes", "comprador", "prospecto"],
  tienda: ["tienda", "negocio", "comercio", "empresa"],
  web: ["web", "sitio", "pagina", "website", "internet", "online"],
  ia: ["ia", "inteligencia", "artificial", "modelo", "gpu", "gpus"],
  canal: ["canal", "youtube", "facebook", "tiktok", "seguidores", "suscriptores"],
  publicar: ["publicar", "publicacion", "subir", "post", "publicado"],
  recordar: ["recordar", "recordatorio", "pendiente", "olvida", "olvidar"],
  familia: ["familia", "esposa", "esposo", "mama", "papa", "hermano", "hermana"],
  ciudad: ["ciudad", "colima", "mexico", "pueblo"],
  archivo: ["archivo", "documento", "carpeta", "pdf"],
  clave: ["clave", "contrasena", "password", "token", "credencial"],
  pago: ["pago", "pagar", "cobro", "factura", "facturacion"],
  animal: ["animal", "animales", "insecto", "garrapata", "chinche", "mosquito"],
};

const termToConcept = new Map<string, string>();
for (const [concept, terms] of Object.entries(CONCEPTS)) {
  for (const t of terms) termToConcept.set(stem(t), concept);
}

// Rasgos de un texto: unigramas con raíz, bigramas, conceptos y n-gramas
// de caracteres (3-5) de cada palabra. Pesos: concepto > palabra > bigrama
// > n-grama de caracteres (estos últimos solo acercan variantes).
export function extractFeatures(text: string): Map<string, number> {
  const words = tokenize(text).map(stem).filter(w => w.length >= 3);
  const feats = new Map<string, number>();
  const add = (key: string, w: number) => feats.set(key, (feats.get(key) ?? 0) + w);
  words.forEach((w, i) => {
    add(`w:${w}`, 1);
    const concept = termToConcept.get(w);
    if (concept) add(`concept:${concept}`, 2.2);
    if (i > 0) add(`b:${words[i - 1]}_${w}`, 0.6);
    const padded = `#${w}#`;
    for (let n = 3; n <= 5; n++) {
      for (let j = 0; j + n <= padded.length; j++) {
        add(`c:${padded.slice(j, j + n)}`, 0.15);
      }
    }
  });
  return feats;
}

// --- Hashing + TF-IDF ------------------------------------------------------

function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export interface EmbedderOptions {
  dim?: number; // dimensión del hashing (def. 512)
  projectedDim?: number; // proyección aleatoria (def. 160; 0 = sin proyectar)
  seed?: number;
}

export class LocalEmbedder {
  readonly dim: number;
  readonly projectedDim: number;
  private seed: number;
  private idf = new Map<string, number>();
  private docCount = 0;
  // Matriz V de la SVD (projectedDim x rank) si se ajustó con corpus.
  svdV: number[][] | null = null;

  constructor(opts: EmbedderOptions = {}) {
    this.dim = opts.dim ?? 512;
    this.projectedDim = opts.projectedDim ?? 160;
    this.seed = opts.seed ?? 20261212;
  }

  get outputDim(): number {
    if (this.svdV) return this.svdV[0]?.length ?? 0;
    return this.projectedDim > 0 ? this.projectedDim : this.dim;
  }

  // Ajusta IDF (y SVD si el corpus alcanza) sobre los documentos dados.
  fit(texts: string[]): this {
    this.docCount = texts.length;
    const df = new Map<string, number>();
    for (const text of texts) {
      for (const key of extractFeatures(text).keys()) {
        df.set(key, (df.get(key) ?? 0) + 1);
      }
    }
    this.idf.clear();
    for (const [key, count] of df) {
      this.idf.set(key, Math.log(1 + texts.length / (1 + count)) + 0.1);
    }
    this.svdV = null;
    if (texts.length >= 12) {
      const matrix = texts.map(t => this.embedRaw(t));
      const rank = Math.min(48, texts.length - 1, this.outputDim);
      const { v } = truncatedSvd(matrix, rank);
      if (v.length && v[0].length >= 4) this.svdV = v;
    }
    return this;
  }

  private idfOf(key: string): number {
    // Rasgo nunca visto en el corpus: peso bajo. Si pesara alto, las
    // palabras de la consulta ausentes de la memoria dominarían el vector
    // y solo aportarían ruido por colisiones de hashing.
    return this.idf.get(key) ?? 0.4;
  }

  // Hashing firmado + TF sublineal + IDF + proyección aleatoria, normalizado.
  private embedRaw(text: string): number[] {
    const vec = new Float64Array(this.dim);
    for (const [key, count] of extractFeatures(text)) {
      const h = fnv1a(key);
      const idx = h % this.dim;
      const sign = (h >> 16) & 1 ? -1 : 1;
      vec[idx] += sign * (1 + Math.log(count)) * this.idfOf(key);
    }
    const projected =
      this.projectedDim > 0 && this.projectedDim < this.dim
        ? randomProject(vec, this.projectedDim, this.seed)
        : Array.from(vec);
    return normalizeVec(projected);
  }

  // Vector final: si hay SVD ajustada, proyecta sobre V (espacio latente
  // comparable con U·Σ de los documentos del índice).
  embed(text: string): number[] {
    const raw = this.embedRaw(text);
    if (!this.svdV) return raw;
    const rank = this.svdV[0].length;
    const out = new Array(rank).fill(0);
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] === 0) continue;
      const row = this.svdV[i];
      for (let k = 0; k < rank; k++) out[k] += raw[i] * row[k];
    }
    return normalizeVec(out);
  }

  toJSON() {
    return {
      dim: this.dim,
      projectedDim: this.projectedDim,
      seed: this.seed,
      docCount: this.docCount,
      idf: [...this.idf.entries()],
      svdV: this.svdV?.map(row => row.map(x => Math.round(x * 1e5) / 1e5)) ?? null,
    };
  }

  static fromJSON(data: any): LocalEmbedder {
    const e = new LocalEmbedder({
      dim: data.dim,
      projectedDim: data.projectedDim,
      seed: data.seed,
    });
    e.docCount = data.docCount ?? 0;
    e.idf = new Map(data.idf ?? []);
    e.svdV = data.svdV ?? null;
    return e;
  }
}

// Proyección aleatoria dispersa determinista (estilo Achlioptas): cada
// coordenada de entrada suma/resta en una de salida según el hash semilla.
export function randomProject(vec: ArrayLike<number>, outDim: number, seed = 1): number[] {
  const out = new Array(outDim).fill(0);
  for (let i = 0; i < vec.length; i++) {
    if (vec[i] === 0) continue;
    const h = fnv1a(`${seed}:${i}`);
    out[h % outDim] += ((h >> 16) & 1 ? -1 : 1) * vec[i];
  }
  return out;
}

export function normalizeVec(vec: number[]): number[] {
  const norm = Math.sqrt(vec.reduce((s, x) => s + x * x, 0));
  return norm === 0 ? vec.slice() : vec.map(x => x / norm);
}

export function cosineSimilarity(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

// SVD truncada a mano: power iteration con deflación sobre A (m x n).
// Devuelve U (m x k), sigma (k), V (n x k) con A ≈ U·diag(sigma)·Vᵀ.
// Inicialización determinista (LCG con semilla) para resultados estables.
export function truncatedSvd(
  matrix: number[][],
  k: number,
  iterations = 40,
): { u: number[][]; sigma: number[]; v: number[][] } {
  const m = matrix.length;
  const n = matrix[0]?.length ?? 0;
  const rank = Math.max(0, Math.min(k, m, n));
  const residual = matrix.map(row => row.slice());
  const uCols: number[][] = [];
  const vCols: number[][] = [];
  const sigma: number[] = [];
  let state = 0x12345678;
  const rand = () => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return state / 0xffffffff - 0.5;
  };
  for (let comp = 0; comp < rank; comp++) {
    let v = Array.from({ length: n }, rand);
    v = normalizeVec(v);
    let u = new Array(m).fill(0);
    let s = 0;
    for (let iter = 0; iter < iterations; iter++) {
      u = residual.map(row => row.reduce((acc, x, j) => acc + x * v[j], 0));
      s = Math.sqrt(u.reduce((acc, x) => acc + x * x, 0));
      if (s < 1e-10) break;
      u = u.map(x => x / s);
      const vNext = new Array(n).fill(0);
      for (let i = 0; i < m; i++) {
        for (let j = 0; j < n; j++) vNext[j] += residual[i][j] * u[i];
      }
      const nv = normalizeVec(vNext);
      const delta = Math.sqrt(nv.reduce((acc, x, j) => acc + (x - v[j]) ** 2, 0));
      v = nv;
      if (delta < 1e-9) break;
    }
    if (s < 1e-10) break;
    // Recalcular u y sigma con el v final para consistencia.
    u = residual.map(row => row.reduce((acc, x, j) => acc + x * v[j], 0));
    s = Math.sqrt(u.reduce((acc, x) => acc + x * x, 0));
    u = u.map(x => x / s);
    uCols.push(u);
    vCols.push(v);
    sigma.push(s);
    for (let i = 0; i < m; i++) {
      for (let j = 0; j < n; j++) residual[i][j] -= s * u[i] * v[j];
    }
  }
  const toRows = (cols: number[][], rows: number) =>
    Array.from({ length: rows }, (_, i) => cols.map(col => col[i]));
  return { u: toRows(uCols, m), sigma, v: toRows(vCols, n) };
}

// --- Índice persistente sobre la memoria -----------------------------------

export interface IndexedDoc {
  file: string;
  line: number;
  text: string;
  hash: string;
  vector: number[];
}

export interface EmbeddingIndex {
  version: 1;
  createdAt: string;
  fingerprint: string;
  embedder: ReturnType<LocalEmbedder["toJSON"]>;
  docs: IndexedDoc[];
}

export const embeddingIndexFile = () => join(HOME, "memory", "embeddings-index.json");

const docHash = (file: string, line: number, text: string) =>
  createHash("sha256").update(`${file}:${line}:${text}`).digest("hex").slice(0, 16);

// Construye (o reusa, si la huella del corpus no cambió) el índice local.
// La huella cubre archivo:línea:texto de cada línea de memoria, así que
// cualquier alta/baja/edición invalida el índice guardado.
export async function buildEmbeddingIndex(
  opts: { force?: boolean; file?: string } = {},
): Promise<{ index: EmbeddingIndex; reused: boolean }> {
  const file = opts.file ?? embeddingIndexFile();
  // Fuera encabezados y líneas de una palabra: solo ruido en el índice.
  const docs = (await collectDocs()).filter(d => d.tokens.length >= 2);
  const fingerprint = createHash("sha256")
    .update(docs.map(d => `${d.file}:${d.line}:${d.text}`).join("\n"))
    .digest("hex");
  if (!opts.force) {
    const existing = await readFile(file, "utf8")
      .then(raw => JSON.parse(raw) as EmbeddingIndex)
      .catch(() => null);
    if (existing && existing.version === 1 && existing.fingerprint === fingerprint) {
      return { index: existing, reused: true };
    }
  }
  const embedder = new LocalEmbedder().fit(docs.map(d => d.text));
  const index: EmbeddingIndex = {
    version: 1,
    createdAt: new Date().toISOString(),
    fingerprint,
    embedder: embedder.toJSON(),
    docs: docs.map(d => ({
      file: d.file,
      line: d.line,
      text: d.text,
      hash: docHash(d.file, d.line, d.text),
      vector: embedder.embed(d.text).map(x => Math.round(x * 1e5) / 1e5),
    })),
  };
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(index));
  return { index, reused: false };
}

// Búsqueda semántica local: coseno sobre el índice; complementa al TF-IDF
// de palabras exactas encontrando sinónimos/paráfrasis simples.
export async function localSemanticSearch(
  query: string,
  limit = 10,
): Promise<{ hits: RecallHit[]; method: string }> {
  const { index } = await buildEmbeddingIndex();
  if (!index.docs.length) return { hits: [], method: "embeddings locales (hashing + tf-idf)" };
  const embedder = LocalEmbedder.fromJSON(index.embedder);
  const qVec = embedder.embed(query);
  const hits = index.docs
    .map(d => ({
      file: d.file,
      line: d.line,
      text: d.text,
      score: cosineSimilarity(qVec, d.vector),
    }))
    .filter(h => h.score > 0.05)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
  return {
    hits,
    method: index.embedder.svdV
      ? "embeddings locales (hashing + tf-idf + SVD)"
      : "embeddings locales (hashing + tf-idf)",
  };
}

// --- Embeddings por API (opcionales, con clave) ----------------------------

export interface ApiEmbeddingsOptions {
  url?: string;
  key?: string;
  model?: string;
  fetchFn?: typeof fetch;
}

// Solo con clave configurada; sin ella, error claro (nunca vectores fingidos).
export async function apiEmbeddings(
  inputs: string[],
  opts: ApiEmbeddingsOptions = {},
): Promise<number[][]> {
  const url = opts.url ?? process.env.AGENT_EMBEDDINGS_URL;
  const key = opts.key ?? process.env.AGENT_EMBEDDINGS_KEY ?? process.env.AGENT_API_KEY;
  const model = opts.model ?? process.env.AGENT_EMBEDDINGS_MODEL;
  if (!url || !key || !model) {
    throw new Error(
      "Embeddings por API no configurados: define AGENT_EMBEDDINGS_URL, " +
        "AGENT_EMBEDDINGS_KEY (o AGENT_API_KEY) y AGENT_EMBEDDINGS_MODEL. " +
        "Sin clave usa los embeddings locales (localSemanticSearch).",
    );
  }
  const fetchFn = opts.fetchFn ?? fetch;
  const res = await fetchFn(`${url.replace(/\/$/, "")}/embeddings`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({ model, input: inputs }),
  });
  if (!res.ok) throw new Error(`Embeddings por API ${res.status}: ${await res.text()}`);
  const data: any = await res.json();
  if (!Array.isArray(data?.data)) throw new Error("Embeddings por API: respuesta sin data[]");
  return data.data
    .slice()
    .sort((a: any, b: any) => (a.index ?? 0) - (b.index ?? 0))
    .map((d: any) => d.embedding as number[]);
}

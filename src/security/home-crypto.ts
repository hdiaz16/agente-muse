// Cifrado del home completo en reposo (ronda E).
//
// Modelo: sellar/abrir el árbol. encryptHome convierte cada archivo
// `x.md` en `x.md.enc` (sobre JSON con AES-256-GCM) y borra el claro;
// decryptHome hace lo inverso. Mientras el home está sellado el agente
// NO debe correr (leerá sobres .enc, no sus archivos): es cifrado en
// reposo para disco robado/respaldo, no cifrado transparente en uso.
//
// Clave: maestra derivada con scrypt de la frase de paso + sal del árbol
// (guardada en el manifiesto). Cada archivo lleva IV aleatorio propio y
// la ruta relativa como AAD: un .enc movido a otra ruta no descifra.
// El tag GCM da integridad: archivo alterado o frase equivocada = error
// claro, y como todo se verifica en memoria ANTES de escribir, un fallo
// no deja el árbol a medias.
//
// Qué queda en claro y por qué:
//  - .crypto.json (manifiesto): sal, parámetros scrypt y un verificador
//    (texto conocido cifrado) para distinguir "frase equivocada" de
//    "archivo alterado". No contiene la clave ni la frase.
//  - vault.json: ya es AES-256-GCM con su propia frase (capa 4);
//    cifrarlo dos veces solo añade riesgo de bloqueo por orden de frases.
//  - *.enc ya cifrados y enlaces simbólicos (se reportan, no se siguen:
//    seguirlos podría cifrar archivos fuera del home).
// Todo lo demás (memoria, auditoría, permisos, usuarios, suscripciones
// push, metas, feed…) se cifra.
import {
  readFile,
  writeFile,
  mkdir,
  readdir,
  rename,
  rm,
  chmod,
} from "node:fs/promises";
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scryptSync,
  createHash,
} from "node:crypto";
import { dirname, join, relative, sep } from "node:path";
import { HOME } from "../tools.ts";
import { registerSecretValue } from "./redact.ts";

export const CRYPTO_MANIFEST = ".crypto.json";
const VERIFIER_PLAINTEXT = "agente-home-crypto-verifier-v1";
const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };
export const MIN_PASSPHRASE_LENGTH = 12;

interface Manifest {
  version: 1;
  kind: "agente-home-crypto";
  salt: string; // base64
  scrypt: { N: number; r: number; p: number };
  verifier: { iv: string; tag: string; data: string };
  createdAt: string;
  rotatedAt?: string;
}

interface FileEnvelope {
  version: 1;
  kind: "agente-home-crypto-file";
  iv: string;
  tag: string;
  data: string; // base64 del contenido original (bytes tal cual)
}

export interface HomeCryptoReport {
  files: string[]; // rutas relativas procesadas
  skipped: { path: string; reason: string }[];
}

function deriveKey(passphrase: string, salt: Buffer, params = SCRYPT): Buffer {
  if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new Error(
      `Frase de paso demasiado corta: mínimo ${MIN_PASSPHRASE_LENGTH} caracteres`,
    );
  }
  registerSecretValue(passphrase); // que nunca aparezca en salidas/logs
  return scryptSync(passphrase, salt, 32, params);
}

function encryptBytes(key: Buffer, aad: string, plain: Buffer): FileEnvelope {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const data = Buffer.concat([cipher.update(plain), cipher.final()]);
  return {
    version: 1,
    kind: "agente-home-crypto-file",
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: data.toString("base64"),
  };
}

function decryptBytes(key: Buffer, aad: string, env: FileEnvelope): Buffer {
  const decipher = createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(env.iv, "base64"),
  );
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(Buffer.from(env.tag, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(env.data, "base64")),
    decipher.final(), // lanza si el tag no verifica (alterado/clave mala)
  ]);
}

function makeManifest(key: Buffer, salt: Buffer): Manifest {
  const v = encryptBytes(key, "verifier", Buffer.from(VERIFIER_PLAINTEXT));
  return {
    version: 1,
    kind: "agente-home-crypto",
    salt: salt.toString("base64"),
    scrypt: { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p },
    verifier: { iv: v.iv, tag: v.tag, data: v.data },
    createdAt: new Date().toISOString(),
  };
}

async function readManifest(homeDir: string): Promise<Manifest | null> {
  const raw = await readFile(join(homeDir, CRYPTO_MANIFEST), "utf8").catch(
    () => null,
  );
  if (!raw) return null;
  const m = JSON.parse(raw) as Manifest;
  if (m.kind !== "agente-home-crypto" || m.version !== 1) {
    throw new Error(`Manifiesto de cifrado no reconocido: ${CRYPTO_MANIFEST}`);
  }
  return m;
}

export async function isHomeEncrypted(homeDir: string = HOME): Promise<boolean> {
  return (await readManifest(homeDir)) !== null;
}

// Clave verificada contra el manifiesto: distingue frase equivocada
// (verificador no descifra) de archivo alterado (verificador ok, un
// archivo no). Lanza error claro en ambos casos.
async function verifiedKey(homeDir: string, passphrase: string): Promise<Buffer> {
  const manifest = await readManifest(homeDir);
  if (!manifest) {
    throw new Error("El home no está cifrado (no hay manifiesto .crypto.json)");
  }
  const key = deriveKey(passphrase, Buffer.from(manifest.salt, "base64"), {
    ...manifest.scrypt,
    maxmem: SCRYPT.maxmem,
  });
  try {
    const plain = decryptBytes(key, "verifier", {
      version: 1,
      kind: "agente-home-crypto-file",
      ...manifest.verifier,
    }).toString("utf8");
    if (plain !== VERIFIER_PLAINTEXT) throw new Error("verificador distinto");
  } catch {
    throw new Error(
      "Frase de paso incorrecta o manifiesto alterado: no se tocó ningún archivo",
    );
  }
  return key;
}

const EXCLUDED = new Set([CRYPTO_MANIFEST, "vault.json"]);

async function walk(
  homeDir: string,
  dir: string,
  out: { files: string[]; skipped: { path: string; reason: string }[] },
): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    const rel = relative(homeDir, full).split(sep).join("/");
    if (entry.isSymbolicLink()) {
      out.skipped.push({ path: rel, reason: "enlace simbólico (no se sigue)" });
    } else if (entry.isDirectory()) {
      await walk(homeDir, full, out);
    } else if (entry.isFile()) {
      out.files.push(rel);
    }
  }
}

async function listTree(homeDir: string) {
  const out = { files: [] as string[], skipped: [] as { path: string; reason: string }[] };
  await walk(homeDir, homeDir, out);
  out.files.sort();
  return out;
}

async function writeAtomic(path: string, data: string | Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${randomBytes(4).toString("hex")}`;
  await writeFile(tmp, data, { mode: 0o600 });
  await rename(tmp, path);
  await chmod(path, 0o600).catch(() => {});
}

export async function encryptHome(
  passphrase: string,
  homeDir: string = HOME,
): Promise<HomeCryptoReport> {
  if (await isHomeEncrypted(homeDir)) {
    throw new Error("El home ya está cifrado; descífralo o rota la clave");
  }
  const salt = randomBytes(16);
  const key = deriveKey(passphrase, salt);
  const { files, skipped } = await listTree(homeDir);
  const report: HomeCryptoReport = { files: [], skipped: [...skipped] };
  // Primero leer y cifrar todo en memoria; luego escribir. Si algo
  // falla a mitad de lectura, el árbol queda intacto.
  const jobs: { rel: string; envelope: string }[] = [];
  for (const rel of files) {
    if (EXCLUDED.has(rel)) {
      report.skipped.push({
        path: rel,
        reason:
          rel === "vault.json"
            ? "ya cifrado con su propia frase (bóveda capa 4)"
            : "manifiesto de cifrado",
      });
      continue;
    }
    if (rel.endsWith(".enc")) {
      report.skipped.push({ path: rel, reason: "ya cifrado (.enc)" });
      continue;
    }
    const plain = await readFile(join(homeDir, rel));
    jobs.push({ rel, envelope: JSON.stringify(encryptBytes(key, rel, plain)) });
  }
  await writeAtomic(
    join(homeDir, CRYPTO_MANIFEST),
    JSON.stringify(makeManifest(key, salt), null, 2),
  );
  for (const job of jobs) {
    await writeAtomic(join(homeDir, `${job.rel}.enc`), job.envelope);
    await rm(join(homeDir, job.rel));
    report.files.push(job.rel);
  }
  return report;
}

// Descifra todo en memoria verificando tags; si un archivo está
// alterado, error claro nombrándolo y no se escribe nada.
async function decryptAll(
  homeDir: string,
  key: Buffer,
): Promise<{ rel: string; plain: Buffer }[]> {
  const { files } = await listTree(homeDir);
  const out: { rel: string; plain: Buffer }[] = [];
  for (const rel of files) {
    if (!rel.endsWith(".enc")) continue;
    const target = rel.slice(0, -".enc".length);
    const raw = await readFile(join(homeDir, rel), "utf8");
    let env: FileEnvelope;
    try {
      env = JSON.parse(raw);
      if (env.kind !== "agente-home-crypto-file") throw new Error("sobre inválido");
    } catch {
      throw new Error(`Archivo cifrado corrupto (sobre ilegible): ${rel}`);
    }
    try {
      out.push({ rel: target, plain: decryptBytes(key, target, env) });
    } catch {
      throw new Error(
        `Integridad fallida en ${rel}: archivo alterado o clave incorrecta (tag GCM no verifica). No se escribió nada.`,
      );
    }
  }
  return out;
}

export async function decryptHome(
  passphrase: string,
  homeDir: string = HOME,
): Promise<HomeCryptoReport> {
  const key = await verifiedKey(homeDir, passphrase);
  const decrypted = await decryptAll(homeDir, key);
  const { skipped } = await listTree(homeDir);
  for (const { rel, plain } of decrypted) {
    await writeAtomic(join(homeDir, rel), plain);
    await rm(join(homeDir, `${rel}.enc`));
  }
  await rm(join(homeDir, CRYPTO_MANIFEST));
  return { files: decrypted.map(d => d.rel), skipped };
}

// Verificación de integridad sin escribir: frase + tag de cada archivo.
export async function verifyHome(
  passphrase: string,
  homeDir: string = HOME,
): Promise<{ ok: boolean; files: string[]; failures: string[] }> {
  const key = await verifiedKey(homeDir, passphrase);
  const { files } = await listTree(homeDir);
  const okFiles: string[] = [];
  const failures: string[] = [];
  for (const rel of files) {
    if (!rel.endsWith(".enc")) continue;
    const target = rel.slice(0, -".enc".length);
    try {
      const env = JSON.parse(await readFile(join(homeDir, rel), "utf8"));
      decryptBytes(key, target, env);
      okFiles.push(rel);
    } catch {
      failures.push(rel);
    }
  }
  return { ok: failures.length === 0, files: okFiles, failures };
}

// Rotación: verifica y descifra todo con la frase vieja (en memoria),
// re-cifra con sal/clave nuevas, comprueba cada sobre nuevo descifrándolo
// y comparando el hash antes de escribir. Si algo falla, no se toca nada.
export async function rotateHomeKey(
  oldPassphrase: string,
  newPassphrase: string,
  homeDir: string = HOME,
): Promise<HomeCryptoReport> {
  if (oldPassphrase === newPassphrase) {
    throw new Error("La frase nueva debe ser distinta de la actual");
  }
  const oldKey = await verifiedKey(homeDir, oldPassphrase);
  const decrypted = await decryptAll(homeDir, oldKey); // integridad total primero
  const salt = randomBytes(16);
  const newKey = deriveKey(newPassphrase, salt);
  const jobs = decrypted.map(({ rel, plain }) => {
    const envelope = encryptBytes(newKey, rel, plain);
    const roundtrip = decryptBytes(newKey, rel, envelope);
    const same =
      createHash("sha256").update(roundtrip).digest("hex") ===
      createHash("sha256").update(plain).digest("hex");
    if (!same) throw new Error(`Verificación de re-cifrado fallida en ${rel}`);
    return { rel, envelope: JSON.stringify(envelope) };
  });
  for (const job of jobs) {
    await writeAtomic(join(homeDir, `${job.rel}.enc`), job.envelope);
  }
  const manifest = makeManifest(newKey, salt);
  manifest.rotatedAt = new Date().toISOString();
  await writeAtomic(
    join(homeDir, CRYPTO_MANIFEST),
    JSON.stringify(manifest, null, 2),
  );
  const { skipped } = await listTree(homeDir);
  return { files: jobs.map(j => j.rel), skipped };
}

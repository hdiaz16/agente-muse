// Bóveda de credenciales cifrada en disco (capa 4).
// AES-256-GCM con clave derivada (scrypt) de AGENT_VAULT_PASSPHRASE.
// Los secretos viven solo aquí y en memoria del proceso: nunca entran
// al contexto del modelo ni se devuelven por herramientas.
import { readFile, writeFile, mkdir, chmod } from "node:fs/promises";
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { dirname, join } from "node:path";
import { HOME } from "../tools.ts";

interface VaultFile {
  version: 1;
  salt: string; // base64
  iv: string;
  tag: string;
  data: string; // JSON cifrado { nombre: secreto }
}

export class Vault {
  private secrets: Record<string, string> | null = null;
  constructor(
    private file = process.env.AGENT_VAULT_FILE ?? join(HOME, "vault.json"),
    private passphrase = process.env.AGENT_VAULT_PASSPHRASE ?? "",
  ) {}

  get configured(): boolean {
    return this.passphrase.length > 0;
  }

  private key(salt: Buffer): Buffer {
    if (!this.configured) throw new Error("Bóveda sin configurar: falta AGENT_VAULT_PASSPHRASE");
    return scryptSync(this.passphrase, salt, 32);
  }

  async load(): Promise<void> {
    if (this.secrets) return;
    const raw = await readFile(this.file, "utf8").catch(() => null);
    if (!raw) {
      this.secrets = {};
      return;
    }
    const f = JSON.parse(raw) as VaultFile;
    const decipher = createDecipheriv(
      "aes-256-gcm",
      this.key(Buffer.from(f.salt, "base64")),
      Buffer.from(f.iv, "base64"),
    );
    decipher.setAuthTag(Buffer.from(f.tag, "base64"));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(f.data, "base64")),
      decipher.final(),
    ]).toString("utf8");
    this.secrets = JSON.parse(plain);
  }

  private async persist(): Promise<void> {
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key(salt), iv);
    const data = Buffer.concat([
      cipher.update(JSON.stringify(this.secrets ?? {}), "utf8"),
      cipher.final(),
    ]);
    const f: VaultFile = {
      version: 1,
      salt: salt.toString("base64"),
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: data.toString("base64"),
    };
    await mkdir(dirname(this.file), { recursive: true });
    await writeFile(this.file, JSON.stringify(f, null, 2), { mode: 0o600 });
    await chmod(this.file, 0o600).catch(() => {});
  }

  async get(name: string): Promise<string | undefined> {
    await this.load();
    return this.secrets?.[name];
  }

  async set(name: string, value: string): Promise<void> {
    await this.load();
    this.secrets![name] = value;
    await this.persist();
  }

  async delete(name: string): Promise<boolean> {
    await this.load();
    const had = name in (this.secrets ?? {});
    delete this.secrets![name];
    if (had) await this.persist();
    return had;
  }

  // Solo nombres, jamás valores: esto sí puede verse en estado/auditoría.
  async names(): Promise<string[]> {
    await this.load();
    return Object.keys(this.secrets ?? {});
  }
}

// Instancia compartida del proceso.
export const vault = new Vault();

// Resuelve un secreto: primero bóveda, luego variable de entorno.
export async function resolveSecret(
  vaultName: string,
  envName: string,
  v: Vault = vault,
): Promise<string | undefined> {
  if (v.configured) {
    const fromVault = await v.get(vaultName).catch(() => undefined);
    if (fromVault) return fromVault;
  }
  return process.env[envName] || undefined;
}

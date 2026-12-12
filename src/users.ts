// Multiusuario (ronda F): roles admin/usuario/invitado, contraseñas con
// scrypt, sesiones con token aleatorio guardado solo como hash SHA-256,
// memoria separada por usuario en home/users/<id>/ y aprobaciones según
// rol. Todo persiste en home/users.json (0600): ni contraseñas ni tokens
// en claro tocan el disco.
//
// Política de aprobación:
//  - invitado: nunca aprueba acciones consecuenciales (solo lectura).
//  - usuario: aprueba lo suyo (ownerId == su id); lo ajeno, no.
//  - admin: aprueba todo y gestiona usuarios.
import {
  readFile,
  writeFile,
  mkdir,
  chmod,
} from "node:fs/promises";
import {
  randomBytes,
  scryptSync,
  timingSafeEqual,
  createHash,
} from "node:crypto";
import { basename, dirname, join } from "node:path";
import { HOME } from "./tools.ts";
import { registerSecretValue } from "./security/redact.ts";

export type Role = "admin" | "usuario" | "invitado";

export interface User {
  id: string;
  username: string;
  role: Role;
  createdAt: string;
  disabled?: boolean;
}

interface StoredUser extends User {
  password: { algo: "scrypt"; salt: string; hash: string; N: number; r: number; p: number };
}

interface StoredSession {
  tokenHash: string; // SHA-256 del token; el token en claro solo lo ve el cliente
  userId: string;
  createdAt: string;
  expiresAt: string;
}

interface UsersFile {
  users: StoredUser[];
  sessions: StoredSession[];
}

const SCRYPT = { N: 32768, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,31}$/;
const USER_ID_RE = /^user-[a-z0-9-]+$/;

function hashPassword(password: string): StoredUser["password"] {
  if (password.length < 8) {
    throw new Error("Contraseña demasiado corta: mínimo 8 caracteres");
  }
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32, SCRYPT);
  return {
    algo: "scrypt",
    salt: salt.toString("base64"),
    hash: hash.toString("base64"),
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
  };
}

function verifyPassword(password: string, stored: StoredUser["password"]): boolean {
  const candidate = scryptSync(password, Buffer.from(stored.salt, "base64"), 32, {
    N: stored.N,
    r: stored.r,
    p: stored.p,
    maxmem: SCRYPT.maxmem,
  });
  const expected = Buffer.from(stored.hash, "base64");
  return candidate.length === expected.length && timingSafeEqual(candidate, expected);
}

const tokenHash = (token: string) =>
  createHash("sha256").update(token).digest("hex");

function publicUser(u: StoredUser): User {
  const { password: _p, ...rest } = u;
  return rest;
}

export class UserStore {
  constructor(
    private file = join(HOME, "users.json"),
    private homeDir: string = HOME,
  ) {}

  private async load(): Promise<UsersFile> {
    const raw = await readFile(this.file, "utf8").catch(
      () => '{"users":[],"sessions":[]}',
    );
    const data = JSON.parse(raw);
    return { users: data.users ?? [], sessions: data.sessions ?? [] };
  }

  private async save(data: UsersFile): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    await writeFile(this.file, JSON.stringify(data, null, 2), { mode: 0o600 });
    await chmod(this.file, 0o600).catch(() => {});
  }

  async listUsers(): Promise<User[]> {
    return (await this.load()).users.map(publicUser);
  }

  // Primer usuario del sistema: solo si no hay ninguno, y nace admin.
  async bootstrapAdmin(username: string, password: string): Promise<User> {
    const data = await this.load();
    if (data.users.length > 0) {
      throw new Error("Ya hay usuarios; el bootstrap solo funciona una vez");
    }
    return this.createIn(data, username, password, "admin");
  }

  async createUser(
    actor: User,
    username: string,
    password: string,
    role: Role,
  ): Promise<User> {
    if (actor.role !== "admin") {
      throw new Error("Solo un admin puede crear usuarios");
    }
    const data = await this.load();
    return this.createIn(data, username, password, role);
  }

  private async createIn(
    data: UsersFile,
    username: string,
    password: string,
    role: Role,
  ): Promise<User> {
    const normalized = username.trim().toLowerCase();
    if (!USERNAME_RE.test(normalized)) {
      throw new Error("Nombre de usuario inválido (3-32: letras, números, . _ -)");
    }
    if (data.users.some(u => u.username === normalized)) {
      throw new Error(`Ya existe el usuario ${normalized}`);
    }
    const user: StoredUser = {
      id: `user-${randomBytes(6).toString("hex")}`,
      username: normalized,
      role,
      createdAt: new Date().toISOString(),
      password: hashPassword(password),
    };
    data.users.push(user);
    await this.save(data);
    await this.ensureUserHome(user.id);
    return publicUser(user);
  }

  async login(
    username: string,
    password: string,
  ): Promise<{ token: string; user: User; expiresAt: string }> {
    const data = await this.load();
    const user = data.users.find(
      u => u.username === username.trim().toLowerCase(),
    );
    // Mismo error exista o no el usuario: no filtrar qué nombres existen.
    if (!user || user.disabled || !verifyPassword(password, user.password)) {
      throw new Error("Usuario o contraseña incorrectos");
    }
    const token = randomBytes(32).toString("base64url");
    registerSecretValue(token);
    const now = Date.now();
    data.sessions = data.sessions.filter(
      s => new Date(s.expiresAt).getTime() > now,
    );
    const session: StoredSession = {
      tokenHash: tokenHash(token),
      userId: user.id,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + SESSION_TTL_MS).toISOString(),
    };
    data.sessions.push(session);
    await this.save(data);
    return { token, user: publicUser(user), expiresAt: session.expiresAt };
  }

  async authenticate(token: string | undefined): Promise<User | null> {
    if (!token) return null;
    const data = await this.load();
    const hash = Buffer.from(tokenHash(token));
    const session = data.sessions.find(s =>
      timingSafeEqual(Buffer.from(s.tokenHash), hash),
    );
    if (!session || new Date(session.expiresAt).getTime() <= Date.now()) {
      return null;
    }
    const user = data.users.find(u => u.id === session.userId);
    if (!user || user.disabled) return null;
    return publicUser(user);
  }

  async logout(token: string): Promise<boolean> {
    const data = await this.load();
    const before = data.sessions.length;
    data.sessions = data.sessions.filter(s => s.tokenHash !== tokenHash(token));
    if (data.sessions.length !== before) await this.save(data);
    return data.sessions.length !== before;
  }

  async setRole(actor: User, userId: string, role: Role): Promise<User> {
    if (actor.role !== "admin") throw new Error("Solo un admin cambia roles");
    const data = await this.load();
    const user = data.users.find(u => u.id === userId);
    if (!user) throw new Error(`Usuario desconocido: ${userId}`);
    if (
      user.role === "admin" &&
      role !== "admin" &&
      data.users.filter(u => u.role === "admin" && !u.disabled).length <= 1
    ) {
      throw new Error("No se puede degradar al último admin");
    }
    user.role = role;
    await this.save(data);
    return publicUser(user);
  }

  async setDisabled(actor: User, userId: string, disabled: boolean): Promise<User> {
    if (actor.role !== "admin") throw new Error("Solo un admin deshabilita usuarios");
    const data = await this.load();
    const user = data.users.find(u => u.id === userId);
    if (!user) throw new Error(`Usuario desconocido: ${userId}`);
    if (
      disabled &&
      user.role === "admin" &&
      data.users.filter(u => u.role === "admin" && !u.disabled).length <= 1
    ) {
      throw new Error("No se puede deshabilitar al último admin");
    }
    user.disabled = disabled;
    if (disabled) {
      data.sessions = data.sessions.filter(s => s.userId !== userId);
    }
    await this.save(data);
    return publicUser(user);
  }

  // Cambio de contraseña: el propio usuario con la actual, o admin resetea.
  // En ambos casos se revocan las sesiones del usuario.
  async changePassword(
    actor: User,
    userId: string,
    newPassword: string,
    currentPassword?: string,
  ): Promise<void> {
    const data = await this.load();
    const user = data.users.find(u => u.id === userId);
    if (!user) throw new Error(`Usuario desconocido: ${userId}`);
    if (actor.id === userId) {
      if (!currentPassword || !verifyPassword(currentPassword, user.password)) {
        throw new Error("Contraseña actual incorrecta");
      }
    } else if (actor.role !== "admin") {
      throw new Error("Solo el propio usuario o un admin cambia la contraseña");
    }
    user.password = hashPassword(newPassword);
    data.sessions = data.sessions.filter(s => s.userId !== userId);
    await this.save(data);
  }

  // --- Memoria separada por usuario -----------------------------------------
  userHome(userId: string): string {
    if (!USER_ID_RE.test(userId)) throw new Error(`Id de usuario inválido: ${userId}`);
    return join(this.homeDir, "users", userId);
  }

  async ensureUserHome(userId: string): Promise<string> {
    const dir = this.userHome(userId);
    await mkdir(join(dir, "memory"), { recursive: true });
    for (const [name, content] of [
      ["MEMORY.md", "# Memoria\n"],
      ["USER.md", ""],
      ["SOUL.md", ""],
    ] as const) {
      const path = join(dir, name);
      const existing = await readFile(path, "utf8").catch(() => null);
      if (existing === null) await writeFile(path, content);
    }
    return dir;
  }

  // Solo nombres base dentro del home del usuario: nada de ../ ni rutas.
  private userFile(userId: string, name: string): string {
    if (basename(name) !== name || name.includes("..")) {
      throw new Error(`Nombre de archivo no permitido: ${name}`);
    }
    return join(this.userHome(userId), name);
  }

  async readUserMemory(userId: string, name = "MEMORY.md"): Promise<string> {
    return readFile(this.userFile(userId, name), "utf8").catch(() => "");
  }

  async writeUserMemory(
    userId: string,
    content: string,
    name = "MEMORY.md",
  ): Promise<void> {
    const path = this.userFile(userId, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }

  async appendUserMemory(userId: string, fact: string): Promise<void> {
    const current = await this.readUserMemory(userId);
    await this.writeUserMemory(userId, current.trimEnd() + `\n- ${fact}\n`);
  }
}

// --- Política de aprobación por rol -------------------------------------------
export function approvalDecision(
  user: User,
  ctx: { ownerId?: string; consequential: boolean },
): { allowed: boolean; reason: string } {
  if (!ctx.consequential) {
    return { allowed: true, reason: "acción no consecuencial: no requiere aprobación" };
  }
  if (user.disabled) return { allowed: false, reason: "usuario deshabilitado" };
  if (user.role === "admin") return { allowed: true, reason: "admin aprueba todo" };
  if (user.role === "invitado") {
    return { allowed: false, reason: "un invitado no aprueba acciones consecuenciales" };
  }
  if (ctx.ownerId && ctx.ownerId !== user.id) {
    return { allowed: false, reason: "un usuario solo aprueba lo suyo" };
  }
  return { allowed: true, reason: "usuario aprobando lo suyo" };
}

export function canApprove(
  user: User,
  ctx: { ownerId?: string; consequential: boolean },
): boolean {
  return approvalDecision(user, ctx).allowed;
}

export const ROLE_CAPABILITIES: Record<Role, string[]> = {
  admin: ["chat", "aprobar-todo", "gestionar-usuarios", "memoria-propia"],
  usuario: ["chat", "aprobar-lo-suyo", "memoria-propia"],
  invitado: ["chat-lectura", "memoria-propia"],
};

// --- Rutas listas para montar en server.ts ------------------------------------
// POST /api/auth/bootstrap  { username, password }  (solo sin usuarios)
// POST /api/auth/login      { username, password }  -> { token, user, expiresAt }
// POST /api/auth/logout     Authorization: Bearer <token>
// GET  /api/auth/me         Authorization: Bearer <token> -> { user }
// GET  /api/users           (admin) lista sin hashes
// POST /api/users           (admin) { username, password, role }
// PATCH /api/users/:id/role (admin) { role }
export function bearerToken(req: Request): string | undefined {
  const header = req.headers.get("authorization") ?? "";
  return header.startsWith("Bearer ") ? header.slice(7) : undefined;
}

export async function requireUser(
  req: Request,
  store: UserStore,
  roles?: Role[],
): Promise<User | Response> {
  const user = await store.authenticate(bearerToken(req));
  if (!user) {
    return Response.json({ ok: false, error: "Sesión inválida o expirada" }, { status: 401 });
  }
  if (roles && !roles.includes(user.role)) {
    return Response.json({ ok: false, error: "Rol sin permiso para esto" }, { status: 403 });
  }
  return user;
}

export async function handleUserRoutes(
  req: Request,
  store: UserStore = new UserStore(),
): Promise<Response | null> {
  const url = new URL(req.url);
  const json = (data: unknown, status = 200) => Response.json(data, { status });
  try {
    if (url.pathname === "/api/auth/bootstrap" && req.method === "POST") {
      const body: any = await req.json();
      const user = await store.bootstrapAdmin(body.username, body.password);
      return json({ ok: true, user }, 201);
    }
    if (url.pathname === "/api/auth/login" && req.method === "POST") {
      const body: any = await req.json();
      const session = await store.login(body.username, body.password);
      return json({ ok: true, ...session });
    }
    if (url.pathname === "/api/auth/logout" && req.method === "POST") {
      const token = bearerToken(req);
      return json({ ok: true, removed: token ? await store.logout(token) : false });
    }
    if (url.pathname === "/api/auth/me" && req.method === "GET") {
      const user = await requireUser(req, store);
      return user instanceof Response ? user : json({ ok: true, user });
    }
    if (url.pathname === "/api/users" && req.method === "GET") {
      const actor = await requireUser(req, store, ["admin"]);
      if (actor instanceof Response) return actor;
      return json({ ok: true, users: await store.listUsers() });
    }
    if (url.pathname === "/api/users" && req.method === "POST") {
      const actor = await requireUser(req, store, ["admin"]);
      if (actor instanceof Response) return actor;
      const body: any = await req.json();
      const user = await store.createUser(actor, body.username, body.password, body.role ?? "usuario");
      return json({ ok: true, user }, 201);
    }
    const roleMatch = url.pathname.match(/^\/api\/users\/([^/]+)\/role$/);
    if (roleMatch && req.method === "PATCH") {
      const actor = await requireUser(req, store, ["admin"]);
      if (actor instanceof Response) return actor;
      const body: any = await req.json();
      const user = await store.setRole(actor, roleMatch[1], body.role);
      return json({ ok: true, user });
    }
    return null;
  } catch (e: any) {
    return json({ ok: false, error: e.message }, 400);
  }
}

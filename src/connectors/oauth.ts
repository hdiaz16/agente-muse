// OAuth 2.0 para Google (ronda B): flujo de código de autorización con
// servidor local de redirección (127.0.0.1, puerto efímero), PKCE S256,
// intercambio y refresco automático. Tokens SOLO en la bóveda cifrada
// (clave "google_oauth_tokens"); nunca se devuelven a herramientas/modelo.
//
// Configuración:
//   AGENT_GOOGLE_CLIENT_ID      (o bóveda google_client_id)
//   AGENT_GOOGLE_CLIENT_SECRET  (o bóveda google_client_secret)
//   AGENT_GOOGLE_AUTH_URL       defecto https://accounts.google.com/o/oauth2/v2/auth
//   AGENT_GOOGLE_TOKEN_URL      defecto https://oauth2.googleapis.com/token
// Las bases configurables permiten probarlo contra un mock local.
import { createHash, randomBytes } from "node:crypto";
import { resolveSecret, vault as sharedVault, type Vault } from "../security/vault.ts";
import { registerSecretValue } from "../security/redact.ts";
import type { FetchFn } from "../web.ts";
import { rateLimitedFetch } from "./ratelimit.ts";

export interface OAuthTokens {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number; // epoch ms
  scope?: string;
  tokenType?: string;
}

const VAULT_KEY = "google_oauth_tokens";
const b64url = (buf: Buffer) =>
  buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export class GoogleOAuth {
  private fetchFn: FetchFn;
  constructor(
    private vault: Vault = sharedVault,
    fetchFn: FetchFn = fetch,
    private authUrl = process.env.AGENT_GOOGLE_AUTH_URL ?? "https://accounts.google.com/o/oauth2/v2/auth",
    private tokenUrl = process.env.AGENT_GOOGLE_TOKEN_URL ?? "https://oauth2.googleapis.com/token",
  ) {
    this.fetchFn = rateLimitedFetch(fetchFn);
  }

  private async clientId(): Promise<string> {
    const id = await resolveSecret("google_client_id", "AGENT_GOOGLE_CLIENT_ID", this.vault);
    if (!id) throw new Error("OAuth Google sin configurar: falta AGENT_GOOGLE_CLIENT_ID (o bóveda google_client_id)");
    return id;
  }
  private async clientSecret(): Promise<string | undefined> {
    const secret = await resolveSecret("google_client_secret", "AGENT_GOOGLE_CLIENT_SECRET", this.vault);
    registerSecretValue(secret);
    return secret;
  }

  async configured(): Promise<boolean> {
    return Boolean(await resolveSecret("google_client_id", "AGENT_GOOGLE_CLIENT_ID", this.vault));
  }

  async hasTokens(): Promise<boolean> {
    return Boolean(await this.loadTokens());
  }

  private async loadTokens(): Promise<OAuthTokens | undefined> {
    if (!this.vault.configured) return undefined;
    const raw = await this.vault.get(VAULT_KEY).catch(() => undefined);
    if (!raw) return undefined;
    try {
      const t = JSON.parse(raw) as OAuthTokens;
      registerSecretValue(t.accessToken);
      registerSecretValue(t.refreshToken);
      return t;
    } catch {
      return undefined;
    }
  }

  private async saveTokens(t: OAuthTokens): Promise<void> {
    if (!this.vault.configured) {
      throw new Error("OAuth: la bóveda no está configurada (AGENT_VAULT_PASSPHRASE); no guardo tokens en claro");
    }
    registerSecretValue(t.accessToken);
    registerSecretValue(t.refreshToken);
    await this.vault.set(VAULT_KEY, JSON.stringify(t));
  }

  // Arranca el servidor de redirección y devuelve la URL de autorización
  // para que el usuario la abra en su navegador + la promesa de tokens.
  // No abre navegador por su cuenta.
  async startFlow(opts: {
    scopes: string[];
    timeoutMs?: number;
    loginHint?: string;
  }): Promise<{ url: string; redirectUri: string; waitForTokens: () => Promise<{ scope?: string; expiresAt: number }> }> {
    if (!this.vault.configured) {
      throw new Error("OAuth: configura primero la bóveda (AGENT_VAULT_PASSPHRASE) para guardar los tokens");
    }
    const clientId = await this.clientId();
    const state = b64url(randomBytes(24));
    const verifier = b64url(randomBytes(48));
    const challenge = b64url(createHash("sha256").update(verifier).digest());
    const timeoutMs = opts.timeoutMs ?? 5 * 60_000;

    let resolveWait!: (v: { scope?: string; expiresAt: number }) => void;
    let rejectWait!: (e: Error) => void;
    const waitPromise = new Promise<{ scope?: string; expiresAt: number }>((res, rej) => {
      resolveWait = res;
      rejectWait = rej;
    });
    // Evita unhandled rejection si nadie espera todavía.
    waitPromise.catch(() => {});

    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async req => {
        const url = new URL(req.url);
        if (url.pathname !== "/callback") return new Response("no", { status: 404 });
        const finish = (ok: boolean, html: string, err?: Error, value?: { scope?: string; expiresAt: number }) => {
          clearTimeout(timer);
          setTimeout(() => server.stop(true), 50);
          if (ok && value) resolveWait(value);
          else rejectWait(err ?? new Error("OAuth cancelado"));
          return new Response(html, { status: ok ? 200 : 400, headers: { "Content-Type": "text/html; charset=utf-8" } });
        };
        const error = url.searchParams.get("error");
        if (error) return finish(false, `<h1>Autorización rechazada</h1><p>${error}</p>`, new Error(`OAuth: ${error}`));
        if (url.searchParams.get("state") !== state) {
          return finish(false, "<h1>Estado inválido</h1>", new Error("OAuth: state no coincide (posible CSRF); flujo abortado"));
        }
        const code = url.searchParams.get("code");
        if (!code) return finish(false, "<h1>Falta el código</h1>", new Error("OAuth: la redirección no trajo code"));
        try {
          const tokens = await this.exchangeCode(code, redirectUri, verifier);
          await this.saveTokens(tokens);
          return finish(
            true,
            "<h1>Listo ✓</h1><p>Cuenta de Google conectada. Ya puedes cerrar esta pestaña.</p>",
            undefined,
            { scope: tokens.scope, expiresAt: tokens.expiresAt },
          );
        } catch (e) {
          return finish(false, "<h1>Error al intercambiar el código</h1>", e as Error);
        }
      },
    });
    const redirectUri = `http://127.0.0.1:${server.port}/callback`;
    const timer = setTimeout(() => {
      server.stop(true);
      rejectWait(new Error(`OAuth: nadie completó la autorización en ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);

    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: opts.scopes.join(" "),
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
      access_type: "offline", // para recibir refresh_token
      prompt: "consent",
      ...(opts.loginHint ? { login_hint: opts.loginHint } : {}),
    });
    return {
      url: `${this.authUrl}?${params}`,
      redirectUri,
      waitForTokens: () => waitPromise,
    };
  }

  private async tokenRequest(form: Record<string, string>): Promise<OAuthTokens> {
    const clientId = await this.clientId();
    const clientSecret = await this.clientSecret();
    const res = await this.fetchFn(this.tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        ...(clientSecret ? { client_secret: clientSecret } : {}),
        ...form,
      }).toString(),
    });
    if (!res.ok) throw new Error(`OAuth token ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const data: any = await res.json();
    if (!data.access_token) throw new Error("OAuth: la respuesta no trae access_token");
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: Date.now() + Number(data.expires_in ?? 3600) * 1000,
      scope: data.scope,
      tokenType: data.token_type,
    };
  }

  private exchangeCode(code: string, redirectUri: string, verifier: string): Promise<OAuthTokens> {
    return this.tokenRequest({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    });
  }

  // Access token vigente; refresca solo si está por vencer (margen 60 s).
  // Devuelve undefined si no hay tokens (para caer a token de entorno).
  async getAccessToken(): Promise<string | undefined> {
    const tokens = await this.loadTokens();
    if (!tokens) return undefined;
    if (tokens.expiresAt - 60_000 > Date.now()) return tokens.accessToken;
    if (!tokens.refreshToken) {
      throw new Error("OAuth: el access token venció y no hay refresh_token; vuelve a conectar la cuenta");
    }
    const fresh = await this.tokenRequest({
      grant_type: "refresh_token",
      refresh_token: tokens.refreshToken,
    });
    const merged: OAuthTokens = {
      ...fresh,
      // Google no siempre devuelve refresh_token nuevo: conservar el anterior.
      refreshToken: fresh.refreshToken ?? tokens.refreshToken,
      scope: fresh.scope ?? tokens.scope,
    };
    await this.saveTokens(merged);
    return merged.accessToken;
  }

  // Para inyectar en Gmail/Calendar/Drive como proveedor de token.
  tokenProvider(): () => Promise<string | undefined> {
    return () => this.getAccessToken();
  }

  async disconnect(): Promise<boolean> {
    if (!this.vault.configured) return false;
    return this.vault.delete(VAULT_KEY);
  }
}

// Scopes habituales del agente.
export const GOOGLE_SCOPES = {
  gmail: "https://www.googleapis.com/auth/gmail.modify",
  calendar: "https://www.googleapis.com/auth/calendar",
  drive: "https://www.googleapis.com/auth/drive",
  docs: "https://www.googleapis.com/auth/documents",
} as const;

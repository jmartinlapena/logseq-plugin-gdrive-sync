import {
  base64UrlEncode,
  constantTimeEqual,
  formUrlEncoded,
  randomBytes,
  sha256Bytes,
} from "../helper/crypto";
import type { IKeyValueStore } from "../storage/kvStore";
import type { GoogleAccountInfo, OAuthScopeMode } from "../types/sync";

const GOOGLE_AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
const GOOGLE_REVOKE_ENDPOINT = "https://oauth2.googleapis.com/revoke";

export const OAUTH_SCOPES: Record<OAuthScopeMode, string> = {
  "drive.file": "https://www.googleapis.com/auth/drive.file",
  drive: "https://www.googleapis.com/auth/drive",
};

export const DEFAULT_REDIRECT_URI = "http://127.0.0.1:53682/callback";
const PENDING_AUTH_TTL_MS = 15 * 60 * 1000;
const REFRESH_SAFETY_WINDOW_MS = 60 * 1000;

const STORAGE_KEYS = {
  clientConfig: "oauth:clientConfig",
  tokens: "oauth:tokens",
  pending: "oauth:pending",
  account: "oauth:account",
} as const;

export interface OAuthClientConfig {
  clientId: string;
  /** Optional for PKCE-only clients; required by Google "Desktop app" OAuth clients. */
  clientSecret?: string;
  redirectUri: string;
  scopeMode: OAuthScopeMode;
}

export interface StoredTokenSet {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  scopeMode: OAuthScopeMode;
  grantedScope?: string;
}

export interface PendingOAuthSession {
  verifier: string;
  state: string;
  redirectUri: string;
  scopeMode: OAuthScopeMode;
  createdAt: number;
}

export interface PreparedAuthorization {
  authUrl: string;
  state: string;
  scopeMode: OAuthScopeMode;
  redirectUri: string;
}

export interface OAuthStatus {
  connected: boolean;
  hasClientConfig: boolean;
  clientId?: string;
  hasClientSecret: boolean;
  redirectUri: string;
  scopeMode: OAuthScopeMode;
  account?: GoogleAccountInfo;
  hasPendingAuthorization: boolean;
  expiresAt?: number;
}

interface GoogleTokenResponse {
  access_token: string;
  expires_in: number;
  refresh_token?: string;
  scope?: string;
  token_type?: string;
}

export type FetchLike = typeof fetch;

/**
 * Manages Google OAuth 2.0 Authorization Code flow with PKCE (S256) and strict `state` validation.
 *
 * Security invariants:
 * - Zero embedded client secrets in source code.
 * - All tokens & client secrets stored strictly outside the Logseq graph (IndexedDB).
 * - Never logs tokens, authorization codes, verifiers, or client secrets.
 * - Defaults to least-privilege `drive.file` scope per architecture plan.
 */
export class OAuthManager {
  private refreshInFlight: Promise<string> | null = null;

  constructor(
    private readonly store: IKeyValueStore,
    private readonly fetchFn: FetchLike = globalThis.fetch.bind(globalThis),
    private readonly nowFn: () => number = () => Date.now()
  ) {}

  async getClientConfig(): Promise<OAuthClientConfig | undefined> {
    return this.store.get<OAuthClientConfig>(STORAGE_KEYS.clientConfig);
  }

  async saveClientConfig(config: {
    clientId: string;
    clientSecret?: string;
    redirectUri?: string;
    scopeMode?: OAuthScopeMode;
  }): Promise<OAuthClientConfig> {
    const clientId = config.clientId.trim();
    if (!clientId) {
      throw new Error("Debes indicar tu Google OAuth Client ID.");
    }
    const existing = await this.getClientConfig();
    const normalized: OAuthClientConfig = {
      clientId,
      clientSecret:
        config.clientSecret !== undefined
          ? config.clientSecret.trim() || undefined
          : existing?.clientSecret,
      redirectUri: (config.redirectUri || existing?.redirectUri || DEFAULT_REDIRECT_URI).trim(),
      scopeMode: config.scopeMode ?? existing?.scopeMode ?? "drive.file",
    };
    await this.store.set(STORAGE_KEYS.clientConfig, normalized);
    return normalized;
  }

  async getAccountInfo(): Promise<GoogleAccountInfo | undefined> {
    return this.store.get<GoogleAccountInfo>(STORAGE_KEYS.account);
  }

  async saveAccountInfo(account: GoogleAccountInfo): Promise<void> {
    await this.store.set(STORAGE_KEYS.account, account);
  }

  async getStatus(): Promise<OAuthStatus> {
    const [clientConfig, tokens, pending, account] = await Promise.all([
      this.store.get<OAuthClientConfig>(STORAGE_KEYS.clientConfig),
      this.store.get<StoredTokenSet>(STORAGE_KEYS.tokens),
      this.store.get<PendingOAuthSession>(STORAGE_KEYS.pending),
      this.store.get<GoogleAccountInfo>(STORAGE_KEYS.account),
    ]);

    const pendingValid = Boolean(
      pending && this.nowFn() - pending.createdAt < PENDING_AUTH_TTL_MS
    );

    return {
      connected: Boolean(tokens?.refreshToken),
      hasClientConfig: Boolean(clientConfig?.clientId),
      clientId: clientConfig?.clientId,
      hasClientSecret: Boolean(clientConfig?.clientSecret),
      redirectUri: clientConfig?.redirectUri ?? DEFAULT_REDIRECT_URI,
      scopeMode: tokens?.scopeMode ?? clientConfig?.scopeMode ?? "drive.file",
      account,
      hasPendingAuthorization: pendingValid,
      expiresAt: tokens?.expiresAt,
    };
  }

  /**
   * Builds a PKCE S256 authorization URL and stores pending verifier + state outside the graph.
   */
  async beginAuthorization(overrideScope?: OAuthScopeMode): Promise<PreparedAuthorization> {
    const clientConfig = await this.getClientConfig();
    if (!clientConfig?.clientId) {
      throw new Error("Configura primero tu Google OAuth Client ID antes de conectar.");
    }

    const scopeMode = overrideScope ?? clientConfig.scopeMode ?? "drive.file";
    const scope = OAUTH_SCOPES[scopeMode];
    const verifier = base64UrlEncode(randomBytes(32));
    const challenge = base64UrlEncode(await sha256Bytes(new TextEncoder().encode(verifier)));
    const state = base64UrlEncode(randomBytes(24));

    const pending: PendingOAuthSession = {
      verifier,
      state,
      redirectUri: clientConfig.redirectUri || DEFAULT_REDIRECT_URI,
      scopeMode,
      createdAt: this.nowFn(),
    };
    await this.store.set(STORAGE_KEYS.pending, pending);

    const params = new URLSearchParams({
      client_id: clientConfig.clientId,
      redirect_uri: pending.redirectUri,
      response_type: "code",
      scope,
      code_challenge: challenge,
      code_challenge_method: "S256",
      access_type: "offline",
      prompt: "consent",
      include_granted_scopes: "false",
      state,
    });

    return {
      authUrl: `${GOOGLE_AUTH_ENDPOINT}?${params.toString()}`,
      state,
      scopeMode,
      redirectUri: pending.redirectUri,
    };
  }

  /**
   * Parses the full callback URL returned to the browser, strictly validates `state`
   * against the stored pending session, and exchanges the authorization code with PKCE.
   */
  async completeAuthorizationFromUrl(callbackUrlRaw: string): Promise<StoredTokenSet> {
    const trimmed = callbackUrlRaw.trim();
    if (!trimmed) {
      throw new Error("Pega la URL completa de redirección del navegador.");
    }

    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error(
        "La entrada no es una URL válida. Copia la URL completa de la barra de direcciones (incluyendo ?code=...&state=...)."
      );
    }

    const oauthError = parsed.searchParams.get("error");
    if (oauthError) {
      const desc = parsed.searchParams.get("error_description");
      await this.store.delete(STORAGE_KEYS.pending);
      throw new Error(
        `Google canceló o rechazó la autorización (${oauthError}${desc ? `: ${desc}` : ""}).`
      );
    }

    const code = parsed.searchParams.get("code")?.trim();
    const returnedState = parsed.searchParams.get("state")?.trim();
    if (!code || !returnedState) {
      throw new Error(
        "La URL de redirección debe contener tanto el parámetro 'code' como 'state' para validar la sesión."
      );
    }

    return this.exchangeCode(code, returnedState);
  }

  async exchangeCode(code: string, returnedState: string): Promise<StoredTokenSet> {
    const [clientConfig, pending] = await Promise.all([
      this.getClientConfig(),
      this.store.get<PendingOAuthSession>(STORAGE_KEYS.pending),
    ]);

    if (!clientConfig?.clientId) {
      throw new Error("Falta el Google OAuth Client ID configurado.");
    }
    if (!pending) {
      throw new Error("No hay ningún inicio de sesión pendiente. Inicia de nuevo la conexión.");
    }
    if (this.nowFn() - pending.createdAt >= PENDING_AUTH_TTL_MS) {
      await this.store.delete(STORAGE_KEYS.pending);
      throw new Error("La sesión de autorización caducó (>15 min). Vuelve a iniciar sesión.");
    }
    if (!constantTimeEqual(pending.state, returnedState)) {
      await this.store.delete(STORAGE_KEYS.pending);
      throw new Error(
        "Validación de seguridad fallida: el parámetro 'state' no coincide. Inicia la conexión de nuevo."
      );
    }

    const payload: Record<string, string> = {
      code,
      client_id: clientConfig.clientId,
      code_verifier: pending.verifier,
      grant_type: "authorization_code",
      redirect_uri: pending.redirectUri,
    };
    if (clientConfig.clientSecret) {
      payload.client_secret = clientConfig.clientSecret;
    }

    const response = await this.fetchFn(GOOGLE_TOKEN_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: formUrlEncoded(payload),
    });

    if (!response.ok) {
      const safeError = await readSafeOAuthError(response);
      throw new Error(`Error al intercambiar el código OAuth (${response.status}): ${safeError}`);
    }

    const data = (await response.json()) as GoogleTokenResponse;
    if (!data.access_token) {
      throw new Error("Google no devolvió un access_token válido.");
    }
    if (!data.refresh_token) {
      throw new Error(
        "Google no devolvió un refresh_token. Revoca el acceso previo en myaccount.google.com/permissions e inicia sesión de nuevo."
      );
    }

    const tokenSet: StoredTokenSet = {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: this.nowFn() + Math.max(60, data.expires_in - 60) * 1000,
      scopeMode: pending.scopeMode,
      grantedScope: data.scope,
    };

    await this.store.set(STORAGE_KEYS.tokens, tokenSet);
    await this.store.delete(STORAGE_KEYS.pending);
    return tokenSet;
  }

  /**
   * Returns a valid access token, refreshing automatically when expired or close to expiry.
   */
  async getValidAccessToken(): Promise<string> {
    const tokens = await this.store.get<StoredTokenSet>(STORAGE_KEYS.tokens);
    if (!tokens?.refreshToken) {
      throw new Error("No hay ninguna cuenta de Google conectada.");
    }

    if (tokens.accessToken && this.nowFn() < tokens.expiresAt - REFRESH_SAFETY_WINDOW_MS) {
      return tokens.accessToken;
    }

    if (this.refreshInFlight) {
      return this.refreshInFlight;
    }

    this.refreshInFlight = this.refreshAccessTokenInternal(tokens).finally(() => {
      this.refreshInFlight = null;
    });
    return this.refreshInFlight;
  }

  private async refreshAccessTokenInternal(tokens: StoredTokenSet): Promise<string> {
    const clientConfig = await this.getClientConfig();
    if (!clientConfig?.clientId) {
      throw new Error("Falta el Google OAuth Client ID para renovar la sesión.");
    }

    const payload: Record<string, string> = {
      client_id: clientConfig.clientId,
      refresh_token: tokens.refreshToken,
      grant_type: "refresh_token",
    };
    if (clientConfig.clientSecret) {
      payload.client_secret = clientConfig.clientSecret;
    }

    const response = await this.fetchFn(GOOGLE_TOKEN_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: formUrlEncoded(payload),
    });

    if (!response.ok) {
      const safeError = await readSafeOAuthError(response);
      if (safeError.includes("invalid_grant")) {
        await this.store.delete(STORAGE_KEYS.tokens);
        throw new Error(
          "Google revocó o caducó la sesión (invalid_grant). Vuelve a conectar tu cuenta. Nota: si tu app OAuth está en modo Testing en Google Cloud, caduca cada 7 días."
        );
      }
      if (safeError.includes("invalid_client") || safeError.includes("unauthorized_client")) {
        throw new Error(
          "Google rechazó el Client ID/Secret. Si cambiaste de cliente OAuth, desconecta y vuelve a conectar."
        );
      }
      throw new Error(`Error al renovar el token OAuth (${response.status}): ${safeError}`);
    }

    const data = (await response.json()) as GoogleTokenResponse;
    if (!data.access_token) {
      throw new Error("La renovación OAuth no devolvió un access_token.");
    }

    const updated: StoredTokenSet = {
      ...tokens,
      accessToken: data.access_token,
      refreshToken: data.refresh_token || tokens.refreshToken,
      expiresAt: this.nowFn() + Math.max(60, data.expires_in - 60) * 1000,
      grantedScope: data.scope ?? tokens.grantedScope,
    };
    await this.store.set(STORAGE_KEYS.tokens, updated);
    return updated.accessToken;
  }

  /**
   * Revokes the Google OAuth token (best-effort) and clears local session tokens/account info.
   */
  async disconnect(clearClientConfig = false): Promise<{ revokedRemotely: boolean }> {
    const tokens = await this.store.get<StoredTokenSet>(STORAGE_KEYS.tokens);
    let revokedRemotely = false;

    const tokenToRevoke = tokens?.refreshToken || tokens?.accessToken;
    if (tokenToRevoke) {
      try {
        const res = await this.fetchFn(GOOGLE_REVOKE_ENDPOINT, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: formUrlEncoded({ token: tokenToRevoke }),
        });
        revokedRemotely = res.ok;
      } catch {
        revokedRemotely = false;
      }
    }

    await Promise.all([
      this.store.delete(STORAGE_KEYS.tokens),
      this.store.delete(STORAGE_KEYS.pending),
      this.store.delete(STORAGE_KEYS.account),
      ...(clearClientConfig ? [this.store.delete(STORAGE_KEYS.clientConfig)] : []),
    ]);

    return { revokedRemotely };
  }

  /**
   * Exports a standard rclone.conf snippet for importing the active Google Drive OAuth session
   * directly into Round Sync / rclone on Android (bypassing Android localhost callback issues).
   */
  async buildRcloneConfig(options: {
    remoteName?: string;
    rootFolderId?: string;
  } = {}): Promise<string> {
    const [clientConfig, tokens] = await Promise.all([
      this.getClientConfig(),
      this.store.get<StoredTokenSet>(STORAGE_KEYS.tokens),
    ]);

    if (!clientConfig?.clientId || !tokens?.refreshToken) {
      throw new Error("Conecta primero tu cuenta de Google en Windows antes de exportar rclone.conf.");
    }

    // Ensure access token is fresh before exporting
    const freshAccessToken = await this.getValidAccessToken();
    const updatedTokens = (await this.store.get<StoredTokenSet>(STORAGE_KEYS.tokens)) ?? tokens;

    const tokenJson = JSON.stringify({
      access_token: freshAccessToken,
      token_type: "Bearer",
      refresh_token: updatedTokens.refreshToken,
      expiry: new Date(updatedTokens.expiresAt).toISOString(),
    });

    const remoteName = (options.remoteName || "gdrive").replace(/[^a-zA-Z0-9_-]/g, "");
    const lines = [
      `[${remoteName || "gdrive"}]`,
      "type = drive",
      `client_id = ${clientConfig.clientId}`,
    ];
    if (clientConfig.clientSecret) {
      lines.push(`client_secret = ${clientConfig.clientSecret}`);
    }
    lines.push(`scope = ${updatedTokens.scopeMode}`);
    if (options.rootFolderId) {
      lines.push(`root_folder_id = ${options.rootFolderId}`);
    }
    lines.push(`token = ${tokenJson}`);
    lines.push("");

    return lines.join("\n");
  }
}

async function readSafeOAuthError(response: Response): Promise<string> {
  try {
    const text = await response.text();
    const parsed = JSON.parse(text) as { error?: string; error_description?: string };
    if (parsed.error) {
      return parsed.error_description
        ? `${parsed.error} (${parsed.error_description})`
        : parsed.error;
    }
    return text.slice(0, 180);
  } catch {
    return response.statusText || "Error desconocido de OAuth";
  }
}

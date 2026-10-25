/**
 * OAuth 2.1 authorization server for a single owner. Public PKCE clients register dynamically; the owner
 * approves each connection on a consent page with MCP_ACCESS_KEY, which never leaves this server.
 * Access and refresh tokens are opaque; a replayed code or refresh token revokes the whole grant.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Response } from "express";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidRequestError,
  InvalidScopeError,
  InvalidTargetError,
  InvalidTokenError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { GrantStore } from "./store.js";

export const SCOPE = "openai";
export const ACCESS_TTL = 3600;
export const REFRESH_TTL = 30 * 86400;
export const CODE_TTL = 120;
export const PENDING_TTL = 600;
export const CLIENT_TTL = 365 * 86400;
export const MAX_CLIENTS = 1000;
export const CONSENT_MAX_FAILURES = 10;
export const CONSENT_WINDOW_SECONDS = 15 * 60;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const STATIC_CLIENT_ID = "static-access-key";

export function newSecret(): string {
  return randomBytes(32).toString("base64url");
}

/** Constant-time comparison of two strings of any length. */
export function safeEqual(a: string, b: string): boolean {
  const left = createHash("sha256").update(a).digest();
  const right = createHash("sha256").update(b).digest();
  return timingSafeEqual(left, right) && a.length === b.length;
}

interface PendingPayload {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state?: string;
  scopes: string[];
}

interface CodePayload extends PendingPayload {
  resource: string;
}

interface TokenPayload {
  clientId: string;
  scopes: string[];
  resource: string;
  expiresAt: number;
}

export interface ConsentView {
  clientName: string;
  redirectUri: string;
}

export type ConsentResult = { kind: "redirect"; location: string } | { kind: "error"; status: number; message: string };

export interface ProviderOptions {
  publicUrl: string;
  accessKey: string;
  store: GrantStore;
  now?: () => number;
}

export function validateRedirectUri(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.username || url.password || url.hash) return false;
  if (url.protocol === "https:") return Boolean(url.hostname);
  // Native clients such as Claude Code listen on a loopback port (RFC 8252).
  return url.protocol === "http:" && LOOPBACK.has(url.hostname);
}

export class OpenAIOAuthProvider implements OAuthServerProvider {
  readonly publicUrl: string;
  readonly resource: string;
  private readonly accessKey: string;
  private readonly store: GrantStore;
  private readonly now: () => number;
  private failures: number[] = [];

  constructor(options: ProviderOptions) {
    this.publicUrl = options.publicUrl.replace(/\/+$/, "");
    this.resource = this.publicUrl + "/mcp";
    this.accessKey = options.accessKey;
    this.store = options.store;
    this.now = options.now ?? (() => Date.now() / 1000);
  }

  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      getClient: (clientId: string) => this.store.get<OAuthClientInformationFull>("client", clientId)?.payload,
      registerClient: (client) => this.registerClient(client as OAuthClientInformationFull),
    };
  }

  registerClient(client: OAuthClientInformationFull): OAuthClientInformationFull {
    const uris = client.redirect_uris ?? [];
    if (uris.length < 1 || uris.length > 10) {
      throw new InvalidClientMetadataError("Provide one to ten redirect URIs.");
    }
    if (!uris.every((uri) => validateRedirectUri(String(uri)))) {
      throw new InvalidClientMetadataError(
        "Redirect URIs must use HTTPS (or http on a loopback address) without credentials or fragments.",
      );
    }
    const grants = client.grant_types ?? ["authorization_code", "refresh_token"];
    if (!grants.every((grant) => grant === "authorization_code" || grant === "refresh_token")) {
      throw new InvalidClientMetadataError("Only authorization_code and refresh_token grants are supported.");
    }
    const responses = client.response_types ?? ["code"];
    if (!responses.every((type) => type === "code")) {
      throw new InvalidClientMetadataError("Only the code response type is supported.");
    }
    if (this.store.count("client") >= MAX_CLIENTS) {
      throw new InvalidClientMetadataError("Registration capacity reached.");
    }
    // Public clients only: whatever was requested, the registered client has no secret (RFC 7591 lets the
    // server replace requested metadata; the response tells the client what was registered).
    const registered: OAuthClientInformationFull = {
      ...client,
      redirect_uris: uris.map(String),
      grant_types: grants,
      response_types: responses,
      token_endpoint_auth_method: "none",
      scope: SCOPE,
    };
    delete registered.client_secret;
    delete registered.client_secret_expires_at;
    this.store.put("client", registered.client_id, registered, CLIENT_TTL);
    return registered;
  }

  /** The resource indicator, if given, must identify this MCP endpoint. */
  resourceMatches(resource: URL | string | undefined): boolean {
    if (resource === undefined) return true;
    const value = String(resource).replace(/#.*$/, "").replace(/\/+$/, "");
    return value === this.resource || value === this.publicUrl;
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    if (!this.resourceMatches(params.resource)) {
      throw new InvalidTargetError("The resource must identify this MCP endpoint.");
    }
    if (!/^[A-Za-z0-9_-]{43}$/.test(params.codeChallenge)) {
      throw new InvalidRequestError("An S256 PKCE code challenge is required.");
    }
    const scopes = (params.scopes ?? []).filter(Boolean);
    if (scopes.some((scope) => scope !== SCOPE)) {
      throw new InvalidScopeError(`Only the "${SCOPE}" scope is supported.`);
    }
    const pending = newSecret();
    const payload: PendingPayload = {
      clientId: client.client_id,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      state: params.state,
      scopes: [SCOPE],
    };
    this.store.put("pending", pending, payload, PENDING_TTL);
    res.redirect(302, `${this.publicUrl}/oauth/consent?request=${encodeURIComponent(pending)}`);
  }

  /** Data for the consent page, or undefined when the request expired. */
  consentView(pending: string): ConsentView | undefined {
    const row = this.store.get<PendingPayload>("pending", pending);
    if (!row || row.used) return undefined;
    const client = this.store.get<OAuthClientInformationFull>("client", row.payload.clientId)?.payload;
    if (!client) return undefined;
    return { clientName: client.client_name || "MCP client", redirectUri: row.payload.redirectUri };
  }

  consentLocked(): boolean {
    const cutoff = this.now() - CONSENT_WINDOW_SECONDS;
    this.failures = this.failures.filter((time) => time > cutoff);
    return this.failures.length >= CONSENT_MAX_FAILURES;
  }

  /** Applies the owner's decision. CSRF and Origin checks happen in the HTTP layer. */
  decideConsent(pending: string, decision: string, key: string): ConsentResult {
    const row = this.store.get<PendingPayload>("pending", pending);
    if (!row || row.used) return { kind: "error", status: 400, message: "Authorization expired. Start again." };
    const params = row.payload;
    if (decision !== "allow") {
      this.store.delete("pending", pending);
      return { kind: "redirect", location: this.callback(params, { error: "access_denied" }) };
    }
    if (this.consentLocked()) {
      return { kind: "error", status: 429, message: "Too many failed attempts. Try again later." };
    }
    if (!safeEqual(key, this.accessKey)) {
      this.failures.push(this.now());
      return { kind: "error", status: 401, message: "Invalid access key." };
    }
    this.store.delete("pending", pending);
    const code = newSecret();
    const payload: CodePayload = { ...params, resource: this.resource };
    this.store.put("code", code, payload, CODE_TTL, newSecret());
    return { kind: "redirect", location: this.callback(params, { code }) };
  }

  private callback(params: PendingPayload, values: Record<string, string>): string {
    const url = new URL(params.redirectUri);
    for (const [name, value] of Object.entries(values)) url.searchParams.set(name, value);
    if (params.state !== undefined) url.searchParams.set("state", params.state);
    url.searchParams.set("iss", this.publicUrl);
    return url.href;
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    const row = this.store.get<CodePayload>("code", code);
    if (!row || row.payload.clientId !== client.client_id) throw new InvalidGrantError("Invalid authorization code.");
    return row.payload.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    if (!this.resourceMatches(resource)) throw new InvalidTargetError("Unknown resource.");
    return this.redeem("code", code, client.client_id, (payload: CodePayload) => {
      if (redirectUri !== undefined && redirectUri !== payload.redirectUri) {
        return "redirect_uri does not match the authorization request.";
      }
      return undefined;
    });
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    if (!this.resourceMatches(resource)) throw new InvalidTargetError("Unknown resource.");
    if (scopes && scopes.some((scope) => scope !== SCOPE)) throw new InvalidScopeError("Scope escalation.");
    return this.redeem("refresh", refreshToken, client.client_id, () => undefined);
  }

  /**
   * Consumes a code or refresh token and issues a new token pair in one transaction. Reuse of an already
   * consumed credential revokes every token of its grant (refresh token rotation, RFC 9700 §4.14).
   */
  private redeem<T extends { clientId: string }>(
    kind: "code" | "refresh",
    secret: string,
    clientId: string,
    check: (payload: T) => string | undefined,
  ): OAuthTokens {
    const outcome = this.store.transaction(() => {
      const row = this.store.get<T>(kind, secret);
      if (!row || row.payload.clientId !== clientId || !row.family) return "Invalid grant.";
      if (row.used) {
        this.store.revokeFamily(row.family);
        return "Grant already used; all tokens of this grant were revoked.";
      }
      const problem = check(row.payload);
      if (problem) return problem;
      this.store.markUsed(kind, secret);
      const access = newSecret();
      const refresh = newSecret();
      const now = this.now();
      const base = { clientId, scopes: [SCOPE], resource: this.resource };
      this.store.put("access", access, { ...base, expiresAt: Math.floor(now + ACCESS_TTL) }, ACCESS_TTL, row.family);
      this.store.put(
        "refresh",
        refresh,
        { ...base, expiresAt: Math.floor(now + REFRESH_TTL) },
        REFRESH_TTL,
        row.family,
      );
      return { access, refresh };
    });
    if (typeof outcome === "string") throw new InvalidGrantError(outcome);
    return {
      access_token: outcome.access,
      token_type: "Bearer",
      expires_in: ACCESS_TTL,
      refresh_token: outcome.refresh,
      scope: SCOPE,
    };
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    if (safeEqual(token, this.accessKey)) {
      return {
        token: "static",
        clientId: STATIC_CLIENT_ID,
        scopes: [SCOPE],
        expiresAt: Math.floor(this.now() + ACCESS_TTL),
        resource: new URL(this.resource),
      };
    }
    const row = this.store.get<TokenPayload>("access", token);
    if (!row) throw new InvalidTokenError("Invalid or expired access token.");
    return {
      token,
      clientId: row.payload.clientId,
      scopes: row.payload.scopes,
      expiresAt: row.payload.expiresAt,
      resource: new URL(row.payload.resource),
    };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    for (const kind of ["access", "refresh"] as const) {
      const row = this.store.get<TokenPayload>(kind, request.token);
      if (row && row.family && row.payload.clientId === client.client_id) {
        this.store.revokeFamily(row.family);
        return;
      }
    }
  }
}

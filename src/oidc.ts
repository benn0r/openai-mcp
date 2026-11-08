/**
 * OpenID Connect relying party for the web login: discovery, authorization code flow with PKCE (S256), state
 * and nonce, and a confidential token exchange. The ID token arrives directly from the token endpoint over
 * TLS, so its issuer is authenticated by the TLS connection (OIDC Core §3.1.3.7, item 6); its claims (iss,
 * aud, azp, exp, iat, nonce) are validated here.
 */
import { createHash } from "node:crypto";
import type { OidcConfig } from "./config.js";
import { newSecret } from "./oauth/provider.js";
import type { GrantStore } from "./oauth/store.js";
import type { Identity } from "./users.js";
import { WEB_BASE, WEB_HOME } from "./web-paths.js";

export const LOGIN_TTL = 600;
const CLOCK_SKEW = 120;
const DISCOVERY_TTL_MS = 3600_000;

export class LoginError extends Error {}

interface ProviderMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  token_endpoint_auth_methods_supported?: string[];
}

interface LoginState {
  verifier: string;
  nonce: string;
  returnTo: string;
}

export type Fetch = typeof fetch;

const trimSlash = (value: string) => value.replace(/\/+$/, "");

/** Only same-site, path-absolute return targets are honoured after login. */
export function safeReturnTo(value: unknown): string {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") || value.includes("\\")) {
    return WEB_HOME;
  }
  return value.length > 2000 ? WEB_HOME : value;
}

export function emailAllowed(email: string | null, verified: boolean, allowed: string[]): boolean {
  if (allowed.length === 0) return true;
  if (!email || !verified) return false;
  const value = email.toLowerCase();
  const domain = value.slice(value.lastIndexOf("@"));
  return allowed.includes(value) || allowed.includes(domain);
}

function decodeJwtPayload(jwt: string): Record<string, unknown> {
  const parts = jwt.split(".");
  if (parts.length !== 3) throw new LoginError("The identity provider returned a malformed ID token.");
  try {
    return JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    throw new LoginError("The identity provider returned a malformed ID token.");
  }
}

export class OidcClient {
  private metadata?: { value: ProviderMetadata; fetchedAt: number };

  constructor(
    private readonly config: OidcConfig,
    private readonly publicUrl: string,
    private readonly store: GrantStore,
    private readonly fetchImpl: Fetch = fetch,
    private readonly now: () => number = () => Date.now() / 1000,
  ) {}

  get redirectUri(): string {
    return `${this.publicUrl}${WEB_BASE}/auth/callback`;
  }

  async discover(): Promise<ProviderMetadata> {
    if (this.metadata && Date.now() - this.metadata.fetchedAt < DISCOVERY_TTL_MS) return this.metadata.value;
    const url = `${trimSlash(this.config.issuer)}/.well-known/openid-configuration`;
    const res = await this.fetchImpl(url, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new LoginError(`OIDC discovery failed (HTTP ${res.status}).`);
    const value = (await res.json()) as ProviderMetadata;
    if (!value.issuer || trimSlash(value.issuer) !== trimSlash(this.config.issuer)) {
      throw new LoginError("OIDC discovery returned a different issuer.");
    }
    for (const endpoint of [value.authorization_endpoint, value.token_endpoint]) {
      const parsed = new URL(endpoint);
      if (parsed.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname)) {
        throw new LoginError("OIDC endpoints must use HTTPS.");
      }
    }
    this.metadata = { value, fetchedAt: Date.now() };
    return value;
  }

  /** Starts a login and returns the provider URL to redirect the browser to. */
  async begin(returnTo: string): Promise<string> {
    const metadata = await this.discover();
    const state = newSecret();
    const login: LoginState = { verifier: newSecret(), nonce: newSecret(), returnTo: safeReturnTo(returnTo) };
    this.store.put("login", state, login, LOGIN_TTL);
    const url = new URL(metadata.authorization_endpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", this.config.clientId);
    url.searchParams.set("redirect_uri", this.redirectUri);
    url.searchParams.set("scope", this.config.scopes);
    url.searchParams.set("state", state);
    url.searchParams.set("nonce", login.nonce);
    url.searchParams.set("code_challenge", createHash("sha256").update(login.verifier).digest("base64url"));
    url.searchParams.set("code_challenge_method", "S256");
    return url.href;
  }

  /** Completes a login from the callback query and returns the verified identity and return path. */
  async complete(
    query: Record<string, unknown>,
  ): Promise<{ identity: Identity; returnTo: string; emailVerified: boolean }> {
    const state = typeof query.state === "string" ? query.state : "";
    const login = state ? this.store.take<LoginState>("login", state) : undefined;
    if (!login) throw new LoginError("This sign-in attempt expired. Please try again.");
    if (typeof query.error === "string")
      throw new LoginError("Sign-in was cancelled or refused by the identity provider.");
    const code = typeof query.code === "string" ? query.code : "";
    if (!code) throw new LoginError("The identity provider did not return an authorization code.");
    const metadata = await this.discover();
    // RFC 9207: when the provider identifies itself, it must be the configured one (mix-up defence).
    if (typeof query.iss === "string" && query.iss !== metadata.issuer) {
      throw new LoginError("The response came from an unexpected identity provider.");
    }

    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: this.redirectUri,
      code_verifier: login.verifier,
    });
    const headers: Record<string, string> = {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    };
    const methods = metadata.token_endpoint_auth_methods_supported ?? ["client_secret_basic"];
    if (methods.includes("client_secret_basic")) {
      const encode = (value: string) => encodeURIComponent(value).replace(/%20/g, "+");
      headers.Authorization =
        "Basic " +
        Buffer.from(`${encode(this.config.clientId)}:${encode(this.config.clientSecret)}`).toString("base64");
    } else {
      body.set("client_id", this.config.clientId);
      body.set("client_secret", this.config.clientSecret);
    }
    const res = await this.fetchImpl(metadata.token_endpoint, {
      method: "POST",
      headers,
      body,
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new LoginError(`The identity provider rejected the sign-in (HTTP ${res.status}).`);
    const tokens = (await res.json()) as { id_token?: unknown };
    if (typeof tokens.id_token !== "string") throw new LoginError("The identity provider returned no ID token.");

    const claims = decodeJwtPayload(tokens.id_token);
    const now = this.now();
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (claims.iss !== metadata.issuer) throw new LoginError("The ID token has an unexpected issuer.");
    if (!audience.includes(this.config.clientId)) throw new LoginError("The ID token was issued to another client.");
    if (audience.length > 1 && claims.azp !== this.config.clientId) {
      throw new LoginError("The ID token was issued to another client.");
    }
    if (typeof claims.exp !== "number" || claims.exp + CLOCK_SKEW < now) throw new LoginError("The ID token expired.");
    if (typeof claims.iat === "number" && claims.iat - CLOCK_SKEW > now) {
      throw new LoginError("The ID token is not valid yet.");
    }
    if (claims.nonce !== login.nonce) throw new LoginError("The ID token does not belong to this sign-in.");
    if (typeof claims.sub !== "string" || !claims.sub) throw new LoginError("The ID token has no subject.");

    const email = typeof claims.email === "string" ? claims.email.slice(0, 254) : null;
    const name =
      [claims.name, claims.preferred_username, email].find((value) => typeof value === "string" && value.trim()) ??
      "User";
    return {
      identity: { issuer: metadata.issuer, subject: claims.sub, email, name: String(name).trim().slice(0, 100) },
      returnTo: login.returnTo,
      // Providers that omit email_verified are trusted to only release verified addresses.
      emailVerified: claims.email_verified !== false,
    };
  }
}

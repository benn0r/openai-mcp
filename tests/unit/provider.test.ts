import { createHash } from "node:crypto";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { Response } from "express";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import {
  ACCESS_TTL,
  OpenAIOAuthProvider,
  REFRESH_TTL,
  principalOf,
  safeEqual,
  validateRedirectUri,
} from "../../src/oauth/provider.js";
import { GrantStore } from "../../src/oauth/store.js";
import { Users } from "../../src/users.js";

/** The signed-in user who approves consent (set in beforeEach). */
let KEY = "";
const PUBLIC = "https://mcp.example.com";
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";

const verifier = "v".repeat(64);
const challenge = createHash("sha256").update(verifier).digest("base64url");

let clock = 1_000_000;
let store: GrantStore;
let provider: OpenAIOAuthProvider;
let users: Users;

function register(overrides: Partial<OAuthClientInformationFull> = {}): OAuthClientInformationFull {
  return provider.registerClient({
    client_id: `client-${Math.random()}`,
    redirect_uris: [CALLBACK],
    client_name: "Claude",
    ...overrides,
  } as OAuthClientInformationFull);
}

async function authorize(client: OAuthClientInformationFull, resource?: string): Promise<string> {
  let location = "";
  const res = { redirect: (_status: number, url: string) => (location = url) } as unknown as Response;
  await provider.authorize(
    client,
    {
      redirectUri: CALLBACK,
      codeChallenge: challenge,
      state: "st",
      scopes: [],
      resource: resource ? new URL(resource) : undefined,
    },
    res,
  );
  const pending = new URL(location).searchParams.get("request");
  expect(new URL(location).pathname).toBe("/app/oauth/consent");
  return pending!;
}

async function codeFor(client: OAuthClientInformationFull): Promise<string> {
  const pending = await authorize(client, `${PUBLIC}/mcp`);
  const result = provider.decideConsent(pending, "allow", KEY);
  expect(result.kind).toBe("redirect");
  const url = new URL((result as { location: string }).location);
  expect(url.searchParams.get("state")).toBe("st");
  expect(url.searchParams.get("iss")).toBe(PUBLIC);
  return url.searchParams.get("code")!;
}

beforeEach(() => {
  clock = 1_000_000;
  store = new GrantStore(":memory:", () => clock);
  users = new Users(store.db, () => clock * 1000);
  KEY = users.upsert({ issuer: "https://id.example.com", subject: "alex", email: "alex@example.com", name: "Alex" }).id;
  provider = new OpenAIOAuthProvider({ publicUrl: PUBLIC, store, users, now: () => clock });
});

describe("dynamic client registration", () => {
  it("registers public clients and drops any secret", () => {
    const client = register({ token_endpoint_auth_method: "client_secret_post", client_secret: "s" });
    expect(client.token_endpoint_auth_method).toBe("none");
    expect(client.client_secret).toBeUndefined();
    expect(provider.clientsStore.getClient(client.client_id)).toMatchObject({ client_name: "Claude" });
  });

  it("accepts one to ten https or loopback redirect URIs", () => {
    expect(() => register({ redirect_uris: [] })).toThrow();
    expect(() => register({ redirect_uris: Array.from({ length: 11 }, (_, i) => `https://a.example/${i}`) })).toThrow();
    expect(() => register({ redirect_uris: ["http://evil.example/cb"] })).toThrow();
    expect(() => register({ redirect_uris: ["https://user:pw@evil.example/cb"] })).toThrow();
    expect(() => register({ redirect_uris: ["https://a.example/cb#frag"] })).toThrow();
    expect(() => register({ redirect_uris: ["javascript:alert(1)"] })).toThrow();
    expect(register({ redirect_uris: ["http://localhost:3334/callback", "http://127.0.0.1/cb"] })).toBeTruthy();
  });

  it("rejects unsupported grant and response types", () => {
    expect(() => register({ grant_types: ["client_credentials"] })).toThrow();
    expect(() => register({ response_types: ["token"] })).toThrow();
  });

  it("validates redirect URIs", () => {
    expect(validateRedirectUri(CALLBACK)).toBe(true);
    expect(validateRedirectUri("http://[::1]:9000/cb")).toBe(true);
    expect(validateRedirectUri("not a url")).toBe(false);
  });
});

describe("authorization", () => {
  it("requires an S256 challenge and the MCP resource", async () => {
    const client = register();
    const res = { redirect: () => undefined } as unknown as Response;
    await expect(
      provider.authorize(client, { redirectUri: CALLBACK, codeChallenge: "short", scopes: [] }, res),
    ).rejects.toThrow(/PKCE/);
    await expect(authorize(client, "https://other.example.com/mcp")).rejects.toThrow(/resource/);
    await expect(authorize(client)).resolves.toBeTruthy();
    await expect(authorize(client, `${PUBLIC}/mcp`)).resolves.toBeTruthy();
  });

  it("shows the consent view only for live requests", async () => {
    const pending = await authorize(register());
    expect(provider.consentView(pending)).toEqual({ clientName: "Claude", redirectUri: CALLBACK });
    expect(provider.consentView("unknown")).toBeUndefined();
    clock += 601;
    expect(provider.consentView(pending)).toBeUndefined();
  });

  it("rejects an unknown user and keeps the request", async () => {
    const pending = await authorize(register());
    expect(provider.decideConsent(pending, "allow", "nobody")).toMatchObject({ kind: "error", status: 403 });
    expect(provider.decideConsent(pending, "allow", KEY).kind).toBe("redirect");
    // The pending request is single-use.
    expect(provider.decideConsent(pending, "allow", KEY)).toMatchObject({ kind: "error", status: 400 });
  });

  it("denial redirects with access_denied", async () => {
    const pending = await authorize(register());
    const result = provider.decideConsent(pending, "deny", "");
    expect(result.kind === "redirect" && new URL(result.location).searchParams.get("error")).toBe("access_denied");
  });

  it("shows the client name for the consent page", async () => {
    const pending = await authorize(register({ client_name: "Claude Code" }));
    expect(provider.consentView(pending)).toEqual({ clientName: "Claude Code", redirectUri: CALLBACK });
  });

  it("compares in constant time without length leaks breaking equality", () => {
    expect(safeEqual("abc", "abc")).toBe(true);
    expect(safeEqual("abc", "abcd")).toBe(false);
  });
});

describe("tokens", () => {
  it("exchanges a code once for one-hour access and 30-day refresh tokens", async () => {
    const client = register();
    const code = await codeFor(client);
    expect(await provider.challengeForAuthorizationCode(client, code)).toBe(challenge);
    const tokens = await provider.exchangeAuthorizationCode(
      client,
      code,
      undefined,
      CALLBACK,
      new URL(`${PUBLIC}/mcp`),
    );
    expect(tokens.expires_in).toBe(ACCESS_TTL);
    expect(tokens.token_type).toBe("Bearer");
    const info = await provider.verifyAccessToken(tokens.access_token);
    expect(info.clientId).toBe(client.client_id);
    expect(principalOf(info)).toEqual({ userId: KEY, clientName: "Claude" });
    expect(users.connections(KEY).map((connection) => connection.clientName)).toEqual(["Claude"]);
    expect(info.resource?.href).toBe(`${PUBLIC}/mcp`);
    clock += ACCESS_TTL + 1;
    await expect(provider.verifyAccessToken(tokens.access_token)).rejects.toThrow();
    // Refresh still works within 30 days.
    const next = await provider.exchangeRefreshToken(client, tokens.refresh_token!);
    await expect(provider.verifyAccessToken(next.access_token)).resolves.toBeTruthy();
    clock += REFRESH_TTL + 1;
    await expect(provider.exchangeRefreshToken(client, next.refresh_token!)).rejects.toThrow();
  });

  it("rejects codes for other clients, redirect URIs or resources, and expired codes", async () => {
    const client = register();
    const other = register();
    const code = await codeFor(client);
    await expect(provider.challengeForAuthorizationCode(other, code)).rejects.toThrow();
    await expect(provider.exchangeAuthorizationCode(other, code)).rejects.toThrow();
    await expect(
      provider.exchangeAuthorizationCode(client, code, undefined, "https://evil.example/cb"),
    ).rejects.toThrow();
    await expect(
      provider.exchangeAuthorizationCode(client, code, undefined, undefined, new URL("https://other.example/mcp")),
    ).rejects.toThrow();
    const late = await codeFor(client);
    clock += 121;
    await expect(provider.exchangeAuthorizationCode(client, late)).rejects.toThrow();
  });

  it("rotates refresh tokens and revokes the grant on replay", async () => {
    const client = register();
    const first = await provider.exchangeAuthorizationCode(client, await codeFor(client));
    const second = await provider.exchangeRefreshToken(client, first.refresh_token!);
    expect(second.refresh_token).not.toBe(first.refresh_token);
    await expect(provider.verifyAccessToken(second.access_token)).resolves.toBeTruthy();
    // Replaying the first refresh token kills the whole family.
    await expect(provider.exchangeRefreshToken(client, first.refresh_token!)).rejects.toThrow(/revoked/);
    await expect(provider.verifyAccessToken(second.access_token)).rejects.toThrow();
    await expect(provider.verifyAccessToken(first.access_token)).rejects.toThrow();
    await expect(provider.exchangeRefreshToken(client, second.refresh_token!)).rejects.toThrow();
  });

  it("revokes the grant when a code is replayed", async () => {
    const client = register();
    const code = await codeFor(client);
    const tokens = await provider.exchangeAuthorizationCode(client, code);
    await expect(provider.exchangeAuthorizationCode(client, code)).rejects.toThrow();
    await expect(provider.verifyAccessToken(tokens.access_token)).rejects.toThrow();
  });

  it("refresh tokens are bound to their client", async () => {
    const client = register();
    const tokens = await provider.exchangeAuthorizationCode(client, await codeFor(client));
    await expect(provider.exchangeRefreshToken(register(), tokens.refresh_token!)).rejects.toThrow();
    await expect(provider.exchangeRefreshToken(client, tokens.refresh_token!)).resolves.toBeTruthy();
  });

  it("revocation removes the grant", async () => {
    const client = register();
    const tokens = await provider.exchangeAuthorizationCode(client, await codeFor(client));
    await provider.revokeToken(client, { token: tokens.refresh_token! });
    await expect(provider.verifyAccessToken(tokens.access_token)).rejects.toThrow();
  });

  it("invalidates tokens when the connection is removed", async () => {
    const client = register();
    const tokens = await provider.exchangeAuthorizationCode(client, await codeFor(client));
    const [connection] = users.connections(KEY);
    provider.revokeGrant(connection!.id);
    await expect(provider.verifyAccessToken(tokens.access_token)).rejects.toThrow();
    await expect(provider.exchangeRefreshToken(client, tokens.refresh_token!)).rejects.toThrow();
    expect(users.connections(KEY)).toEqual([]);
  });
});

describe("store", () => {
  it("creates the database owner-only and stores only hashes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openai-mcp-"));
    const path = join(dir, "oauth.db");
    const fileStore = new GrantStore(path);
    fileStore.put("access", "secret-token", { a: 1 }, 60, "fam");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(fileStore.get("access", "secret-token")?.payload).toEqual({ a: 1 });
    fileStore.close();
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(path).includes(Buffer.from("secret-token"))).toBe(false);
  });
});

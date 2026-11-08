import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import type { AddressInfo, LookupFunction } from "node:net";
import { createServer, request, type Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Budget } from "../../src/budget.js";
import { loadConfig } from "../../src/config.js";
import { allowedHostnames, createApp, hostAllowed, hostnameOf, originAllowed } from "../../src/http.js";
import { Library } from "../../src/media.js";
import { OpenAIOAuthProvider } from "../../src/oauth/provider.js";
import { GrantStore } from "../../src/oauth/store.js";
import { OidcClient } from "../../src/oidc.js";
import { OpenAIClient } from "../../src/openai.js";
import { enabledTools } from "../../src/policy.js";
import { MediaService } from "../../src/service.js";
import { Users } from "../../src/users.js";
import { PNG_B64, startFakeOpenAI, type FakeOpenAI } from "../support/fake-openai.mjs";
import { CLIENT_ID, CLIENT_SECRET, startMockOidc, type MockOidc } from "../support/mock-oidc.mjs";
import { Jar, authorize, csrfOf, signIn, type TestUser } from "../support/session.mjs";

const ALEX: TestUser = { name: "Alex Example", email: "alex@example.com" };
const BEA: TestUser = { name: "Bea Example", email: "bea@example.com" };
const body = (res: Response): Promise<any> => res.json();
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";

describe("host and origin validation", () => {
  const allowed = allowedHostnames("https://mcp.example.com", ["proxy.internal:8080"]);
  it("accepts the public host, loopback and extra hosts", () => {
    expect(hostAllowed("mcp.example.com", allowed)).toBe(true);
    expect(hostAllowed("MCP.example.com:443", allowed)).toBe(true);
    expect(hostAllowed("127.0.0.1:8080", allowed)).toBe(true);
    expect(hostAllowed("localhost", allowed)).toBe(true);
    expect(hostAllowed("[::1]:8080", allowed)).toBe(true);
    expect(hostAllowed("proxy.internal", allowed)).toBe(true);
  });
  it("rejects other or missing hosts", () => {
    expect(hostAllowed("evil.example", allowed)).toBe(false);
    expect(hostAllowed("mcp.example.com.evil.example", allowed)).toBe(false);
    expect(hostAllowed(undefined, allowed)).toBe(false);
    expect(hostAllowed("", allowed)).toBe(false);
  });
  it("parses host headers", () => {
    expect(hostnameOf("[::1]:80")).toBe("[::1]");
    expect(hostnameOf("Example.COM:8443")).toBe("example.com");
  });
  it("accepts only our origin or loopback origins", () => {
    expect(originAllowed(undefined, "https://mcp.example.com")).toBe(true);
    expect(originAllowed("https://mcp.example.com", "https://mcp.example.com")).toBe(true);
    expect(originAllowed("http://localhost:6274", "https://mcp.example.com")).toBe(true);
    expect(originAllowed("https://evil.example", "https://mcp.example.com")).toBe(false);
    expect(originAllowed("null", "https://mcp.example.com")).toBe(false);
  });
});

describe("HTTP application", () => {
  let http: HttpServer;
  let base = "";
  let fake: FakeOpenAI;
  let files: HttpServer;
  let filesPort = 0;
  let budget: Budget;
  let oidcMock: MockOidc;
  let library: Library;
  /** Alex's MCP access token (client "Claude"). */
  let KEY = "";

  beforeAll(async () => {
    fake = await startFakeOpenAI();
    oidcMock = await startMockOidc();
    // Serves input files; reachable only through the test lookup below, like a public host.
    files = await new Promise<HttpServer>((resolve) => {
      const server = createServer((req, res) => {
        if (req.url === "/cat.png")
          return res.writeHead(200, { "Content-Type": "image/png" }).end(Buffer.from(PNG_B64, "base64"));
        if (req.url === "/memo.m4a") return res.writeHead(200, { "Content-Type": "audio/mp4" }).end("fake-audio");
        if (req.url === "/page.html") return res.writeHead(200, { "Content-Type": "text/html" }).end("<html>");
        res.writeHead(404).end();
      });
      server.listen(0, "127.0.0.1", () => resolve(server));
    });
    filesPort = (files.address() as AddressInfo).port;
    const testLookup: LookupFunction = (host, options, callback) => {
      if (host !== "files.example") return callback(new Error("unknown host"), "", 0);
      if (options.all)
        return (callback as never as (e: null, a: unknown[]) => void)(null, [{ address: "127.0.0.1", family: 4 }]);
      callback(null, "127.0.0.1", 4);
    };

    const dir = mkdtempSync(join(tmpdir(), "openai-mcp-http-"));
    // Listen first, so that PUBLIC_URL (and the OpenID redirect URI) carries the real port.
    http = createServer();
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    const config = loadConfig({
      PUBLIC_URL: base,
      OIDC_ISSUER: oidcMock.issuer,
      OIDC_CLIENT_ID: CLIENT_ID,
      OIDC_CLIENT_SECRET: CLIENT_SECRET,
      LEGACY_OWNER_EMAIL: "alex@example.com",
      WEB_ROOT: join(dir, "no-web-build"),
      OPENAI_API_KEY: "sk-test-not-real",
      OPENAI_BASE_URL: fake.url,
      OPENAI_MCP_DAILY_LIMIT_USD: "1",
    });
    const db = new DatabaseSync(":memory:");
    budget = new Budget(db, { dailyUsd: config.dailyLimitUsd, monthlyUsd: config.monthlyLimitUsd });
    library = new Library({
      db,
      dir: join(dir, "media"),
      keyPath: join(dir, "link.key"),
      publicUrl: config.publicUrl,
      retentionDays: 30,
      linkTtlSeconds: 3600,
    });
    const store = new GrantStore(":memory:");
    const users = new Users(store.db);
    // Media from before users existed; the legacy owner (alex@example.com) claims it on first sign-in.
    library.add({
      userId: null as unknown as string,
      kind: "image",
      mime: "image/png",
      data: Buffer.from(PNG_B64, "base64"),
      source: "generated",
      prompt: "legacy fox",
    });
    const app = createApp({
      config,
      provider: new OpenAIOAuthProvider({ publicUrl: config.publicUrl, store, users }),
      users,
      oidc: new OidcClient(config.oidc, config.publicUrl, store),
      service: new MediaService({
        config,
        openai: new OpenAIClient(config.openai),
        library,
        budget,
        fetchLookup: testLookup,
      }),
      allowed: enabledTools({ OPENAI_MCP_ENABLE_DELETE_MEDIA: "true" }),
    });
    http.on("request", app);
    KEY = await mcpToken(ALEX, "Claude");
  });

  afterAll(async () => {
    http.close();
    files.close();
    await fake.close();
    await oidcMock.close();
  });

  /** Registers a client and runs the OAuth flow with sign-in and consent as the user; returns tokens. */
  async function oauth(user: TestUser, clientName: string, jar?: Jar) {
    const reg = await fetch(`${base}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: [CALLBACK], client_name: clientName, token_endpoint_auth_method: "none" }),
    });
    const client = await body(reg);
    const verifier = "v".repeat(50);
    const flow = await authorize(
      base,
      user,
      {
        response_type: "code",
        client_id: client.client_id,
        redirect_uri: CALLBACK,
        code_challenge: createHash("sha256").update(verifier).digest("base64url"),
        code_challenge_method: "S256",
        state: "s",
      },
      "allow",
      jar,
    );
    const code = new URL(flow.location!).searchParams.get("code")!;
    const issued = await fetch(`${base}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: client.client_id,
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        redirect_uri: CALLBACK,
      }),
    });
    return { ...(await body(issued)), jar: flow.jar } as { access_token: string; refresh_token: string; jar: Jar };
  }
  const mcpToken = async (user: TestUser, clientName: string) => (await oauth(user, clientName)).access_token;

  const rpc = (token: string, method: string, params: unknown = {}, headers: Record<string, string> = {}) =>
    fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  const call = async (name: string, args: Record<string, unknown>, token = KEY) =>
    (await body(await rpc(token, "tools/call", { name, arguments: args }))).result;
  const summary = (result: any) => JSON.parse(result.content[0].text);
  // Links point at PUBLIC_URL, which is the test server.
  const local = (url: string) => url;

  it("serves health without authentication", async () => {
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(await body(res)).toEqual({ status: "ok" });
  });

  it("answers unauthenticated MCP requests with a resource metadata challenge", async () => {
    const res = await rpc("", "tools/list");
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(
      `resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
    );
  });

  it("rejects foreign Host and Origin headers", async () => {
    // fetch cannot override Host, so use node:http.
    const status = await new Promise<number | undefined>((resolve, reject) => {
      request(`${base}/.well-known/oauth-authorization-server`, { headers: { Host: "evil.example" } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      })
        .on("error", reject)
        .end();
    });
    expect(status).toBe(421);
    const origin = await rpc(KEY, "tools/list", {}, { Origin: "https://evil.example" });
    expect(origin.status).toBe(403);
  });

  it("publishes discovery metadata", async () => {
    const as = await body(await fetch(`${base}/.well-known/oauth-authorization-server`));
    expect(as).toMatchObject({
      issuer: base,
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: ["openai"],
    });
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const prm = await body(await fetch(base + path));
      expect(prm).toMatchObject({ resource: `${base}/mcp`, authorization_servers: [base] });
    }
  });

  it("lists the enabled tools with instructions", async () => {
    const init = await body(
      await rpc(KEY, "initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "t", version: "1" },
      }),
    );
    expect(init.result.serverInfo.name).toBe("openai-mcp");
    expect(init.result.instructions).toMatch(/media library/);
    const list = await body(await rpc(KEY, "tools/list"));
    expect(list.result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual([
      "create_upload",
      "delete_media",
      "edit_image",
      "generate_image",
      "get_media",
      "get_usage",
      "list_media",
      "text_to_speech",
      "transcribe_audio",
    ]);
    const generate = list.result.tools.find((tool: { name: string }) => tool.name === "generate_image");
    expect(generate.inputSchema.properties.model.enum).toEqual(["gpt-image-2", "gpt-image-1", "gpt-image-1-mini"]);
  });

  it("generates an image, stores it and serves it through a signed link", async () => {
    const result = await call("generate_image", { prompt: "e2e-secret-prompt: a fox", quality: "low" });
    expect(result.isError).toBeFalsy();
    const sent = fake.requests.at(-1)!;
    expect(sent.path).toBe("/v1/images/generations");
    expect(sent.authorization).toBe("Bearer sk-test-not-real");
    expect(JSON.parse(sent.body.toString())).toMatchObject({
      model: "gpt-image-2",
      prompt: "e2e-secret-prompt: a fox",
      n: 1,
      size: "1024x1024",
      quality: "low",
      output_format: "png",
    });
    const info = summary(result);
    expect(info.cost_usd).toBeGreaterThan(0);
    const image = info.images[0];
    expect(image.id).toMatch(/^img_/);
    expect(result.content[1]).toEqual({ type: "image", data: PNG_B64, mimeType: "image/png" });

    const download = await fetch(local(image.url));
    expect(download.status).toBe(200);
    expect(download.headers.get("content-type")).toBe("image/png");
    expect(download.headers.get("content-security-policy")).toContain("sandbox");
    expect(Buffer.from(await download.arrayBuffer()).toString("base64")).toBe(PNG_B64);
    const forged = new URL(local(image.url));
    forged.searchParams.set("sig", "x".repeat(43));
    expect((await fetch(forged)).status).toBe(404);
    expect((await fetch(`${base}/media/${image.id}.png`)).status).toBe(404);

    const listed = summary(await call("list_media", { kind: "image" }));
    expect(listed.items.map((item: { id: string }) => item.id)).toContain(image.id);
    const got = await call("get_media", { id: image.id, inline: false });
    expect(got.content).toHaveLength(1);
    expect(summary(got).prompt).toBe("e2e-secret-prompt: a fox");
  });

  it("edits images from the library, a link and a public URL", async () => {
    const generated = summary(await call("generate_image", { prompt: "base" })).images[0];
    const result = await call("edit_image", {
      prompt: "combine",
      images: [
        { media_id: generated.id },
        { url: generated.url },
        { url: `http://files.example:${filesPort}/cat.png` },
      ],
    });
    expect(result.isError).toBeFalsy();
    const sent = fake.requests.at(-1)!;
    expect(sent.path).toBe("/v1/images/edits");
    expect(sent.contentType).toMatch(/^multipart\/form-data/);
    expect(sent.body.toString("latin1").match(/name="image\[\]"/g)).toHaveLength(3);
    const edited = summary(result).images[0];
    expect(edited.source).toBe("edited");
    expect(edited.parents).toHaveLength(3);
    expect(edited.parents.slice(0, 2)).toEqual([generated.id, generated.id]);

    const bad = await call("edit_image", {
      prompt: "x",
      images: [{ url: `http://files.example:${filesPort}/page.html` }],
    });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toMatch(/not a PNG, JPEG or WebP/);
    const twoRefs = await call("edit_image", { prompt: "x", images: [{ media_id: generated.id, data: PNG_B64 }] });
    expect(twoRefs.content[0].text).toMatch(/exactly one/);
    const internal = await call("edit_image", { prompt: "x", images: [{ url: "http://127.0.0.1:8080/health" }] });
    expect(internal.content[0].text).toMatch(/non-public/);
  });

  it("creates speech and transcribes audio", async () => {
    const speech = await call("text_to_speech", { text: "Dinner is ready", voice: "coral", instructions: "cheerful" });
    expect(speech.isError).toBeFalsy();
    expect(JSON.parse(fake.requests.at(-1)!.body.toString())).toMatchObject({
      model: "gpt-4o-mini-tts",
      input: "Dinner is ready",
      voice: "coral",
      instructions: "cheerful",
      response_format: "mp3",
    });
    const audio = summary(speech).audio;
    expect(audio.mime).toBe("audio/mpeg");
    const download = await fetch(local(audio.url));
    expect(await download.text()).toBe("ID3fake-mp3");

    const transcript = await call("transcribe_audio", {
      audio: { url: `http://files.example:${filesPort}/memo.m4a` },
      language: "de",
    });
    expect(transcript.isError).toBeFalsy();
    expect(transcript.content[0].text).toMatch(/^hello from the fake transcription/);
    const sent = fake.requests.at(-1)!.body.toString("latin1");
    expect(sent).toContain('filename="audio.m4a"');
    expect(sent).toContain("gpt-4o-transcribe");

    const fromLibrary = await call("transcribe_audio", { audio: { media_id: audio.id } });
    expect(fromLibrary.isError).toBeFalsy();
    const unsupported = await call("transcribe_audio", { audio: { data: "aGVsbG8=", filename: "notes.txt" } });
    expect(unsupported.content[0].text).toMatch(/Unsupported audio type/);
  });

  it("accepts direct uploads to a signed single-use URL", async () => {
    const ticket = summary(await call("create_upload", {}));
    expect(ticket.curl).toContain(ticket.upload_url);
    const url = local(ticket.upload_url);

    const html = await fetch(url, { method: "PUT", body: "<html>" });
    expect(html.status).toBe(415);
    const empty = await fetch(url, { method: "PUT", body: "" });
    expect(empty.status).toBe(400);

    // A rejected file does not use up the ticket.
    const put = await fetch(url, { method: "PUT", body: Buffer.from(PNG_B64, "base64") });
    expect(put.status).toBe(201);
    const stored = await body(put);
    expect(stored).toMatchObject({ kind: "image", mime: "image/png" });
    expect((await fetch(url, { method: "PUT", body: Buffer.from(PNG_B64, "base64") })).status).toBe(404);

    const edited = await call("edit_image", { prompt: "add a hat", images: [{ media_id: stored.media_id }] });
    expect(edited.isError).toBeFalsy();
    expect(summary(edited).images[0].parents).toEqual([stored.media_id]);

    const audioTicket = summary(await call("create_upload", {}));
    const posted = await fetch(local(audioTicket.upload_url), {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: Buffer.from("\0\0\0\x20ftypM4A \0\0fake-audio", "latin1"),
    });
    expect(posted.status).toBe(201);
    const audio = await body(posted);
    expect(audio).toMatchObject({ kind: "audio", mime: "audio/mp4" });
    const transcript = await call("transcribe_audio", { audio: { media_id: audio.media_id } });
    expect(transcript.isError).toBeFalsy();
    expect(fake.requests.at(-1)!.body.toString("latin1")).toContain('filename="audio.m4a"');

    const forged = new URL(url);
    forged.searchParams.set("sig", "x".repeat(43));
    expect((await fetch(forged, { method: "PUT", body: Buffer.from(PNG_B64, "base64") })).status).toBe(404);
  });

  it("passes OpenAI errors through as tool errors", async () => {
    fake.failNext(403, "Your organization must be verified to use the model gpt-image-2.");
    const result = await call("generate_image", { prompt: "x" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(
      "OpenAI API error 403: Your organization must be verified to use the model gpt-image-2.",
    );
  });

  it("validates arguments", async () => {
    const res = await body(
      await rpc(KEY, "tools/call", { name: "generate_image", arguments: { prompt: "x", size: "huge" } }),
    );
    expect(JSON.stringify(res)).toMatch(/size/);
    const model = await body(
      await rpc(KEY, "tools/call", { name: "generate_image", arguments: { prompt: "x", model: "dall-e-3" } }),
    );
    expect(JSON.stringify(model)).toMatch(/model/);
  });

  it("reports usage and enforces the daily limit", async () => {
    const usage = summary(await call("get_usage", {}));
    expect(usage.dailyLimitUsd).toBe(1);
    expect(usage.todayUsd).toBeGreaterThan(0);
    expect(usage.byTool.map((row: { tool: string }) => row.tool)).toContain("generate_image");
    const before = fake.requests.length;
    const refused = await call("generate_image", { prompt: "x", quality: "high", size: "1536x1024", n: 4 });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/Daily spending limit/);
    expect(fake.requests.length).toBe(before);
  });

  it("deletes media", async () => {
    const image = summary(await call("generate_image", { prompt: "to delete", quality: "low" })).images[0];
    expect((await call("delete_media", { id: image.id })).isError).toBeFalsy();
    expect((await call("get_media", { id: image.id })).isError).toBe(true);
    expect((await fetch(local(image.url))).status).toBe(404);
  });

  it("completes the OAuth flow with PocketID sign-in, consent, PKCE and refresh", async () => {
    const reg = await fetch(`${base}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: [CALLBACK], client_name: "Claude", token_endpoint_auth_method: "none" }),
    });
    expect(reg.status).toBe(201);
    const client = await body(reg);

    const verifier = "x".repeat(50);
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const authorizeUrl = new URL(`${base}/authorize`);
    for (const [k, v] of Object.entries({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: CALLBACK,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "abc",
      resource: `${base}/mcp`,
    })) {
      authorizeUrl.searchParams.set(k, v);
    }
    const auth = await fetch(authorizeUrl, { redirect: "manual" });
    expect(auth.status).toBe(302);
    const consentPath = auth.headers.get("location")!;
    expect(new URL(consentPath).pathname).toBe("/app/oauth/consent");

    // Signed out, the consent page sends the browser to sign in first.
    const signedOut = await fetch(consentPath, { redirect: "manual" });
    expect(signedOut.status).toBe(303);
    expect(signedOut.headers.get("location")).toMatch(/^\/app\/login\?returnTo=/);

    const { jar, res: page, url } = await signIn(base, ALEX, consentPath);
    expect(url.href).toBe(consentPath);
    expect(page.headers.get("content-security-policy")).toContain("form-action 'self' https://claude.ai");
    expect(page.headers.get("referrer-policy")).toBe("same-origin");
    const html = await page.text();
    expect(html).toContain("Claude");
    expect(html).toContain("Alex Example");
    expect(html).not.toMatch(/access key/i);
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1]!;

    const post = (form: Record<string, string>, headers: Record<string, string> = {}, cookie = jar.header()) =>
      fetch(consentPath, {
        method: "POST",
        redirect: "manual",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookie, ...headers },
        body: new URLSearchParams(form),
      });
    expect((await post({ csrf: "forged", decision: "allow" })).status).toBe(403);
    expect((await post({ csrf, decision: "allow" }, { Origin: "https://evil.example" })).status).toBe(403);
    // Without the session cookie the form is refused, even with the right token.
    expect((await post({ csrf, decision: "allow" }, { Origin: "null" }, "")).status).toBe(403);
    const approved = await post({ csrf, decision: "allow" }, { Origin: base });
    expect(approved.status).toBe(303);
    const callback = new URL(approved.headers.get("location")!);
    expect(callback.origin + callback.pathname).toBe(CALLBACK);
    expect(callback.searchParams.get("state")).toBe("abc");

    const token = (form: Record<string, string>) =>
      fetch(`${base}/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: client.client_id, ...form }),
      });
    const bad = await token({
      grant_type: "authorization_code",
      code: callback.searchParams.get("code")!,
      code_verifier: "y".repeat(50),
      redirect_uri: CALLBACK,
    });
    expect(bad.status).toBe(400);
    const issued = await token({
      grant_type: "authorization_code",
      code: callback.searchParams.get("code")!,
      code_verifier: verifier,
      redirect_uri: CALLBACK,
      resource: `${base}/mcp`,
    });
    expect(issued.status).toBe(200);
    const tokens = await body(issued);
    expect(tokens.expires_in).toBe(3600);
    expect((await rpc(tokens.access_token, "tools/list")).status).toBe(200);

    const refreshed = await body(await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token }));
    expect(refreshed.access_token).toBeTruthy();
    expect((await rpc(refreshed.access_token, "tools/list")).status).toBe(200);
    const replay = await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token });
    expect(replay.status).toBe(400);
    expect((await rpc(refreshed.access_token, "tools/list")).status).toBe(401);
  });

  it("refuses the removed static access key", async () => {
    expect((await rpc("unit-test-access-key-0123456789abcdef", "tools/list")).status).toBe(401);
  });

  describe("web app", () => {
    const api = (jar: Jar, path: string, init: RequestInit = {}) =>
      fetch(`${base}/api${path}`, { ...init, headers: { Cookie: jar.header(), ...(init.headers ?? {}) } });
    const send = async (jar: Jar, method: string, path: string, json?: unknown, extra: Record<string, string> = {}) =>
      api(jar, path, {
        method,
        headers: { "Content-Type": "application/json", "X-CSRF-Token": await csrfOf(base, jar), ...extra },
        body: json === undefined ? undefined : JSON.stringify(json),
      });

    it("requires a session and serves the sign-in pages", async () => {
      expect((await fetch(`${base}/api/me`)).status).toBe(401);
      const root = await fetch(`${base}/`, { redirect: "manual" });
      expect(root.headers.get("location")).toBe("/app/");
      const login = await fetch(`${base}/app/login`, { redirect: "manual" });
      expect(login.status).toBe(303);
      expect(login.headers.get("location")).toContain(`${oidcMock.issuer}/authorize`);
      const { jar } = await signIn(base, ALEX);
      const me = await body(await api(jar, "/me"));
      expect(me.user).toMatchObject({ name: "Alex Example", email: "alex@example.com" });
      expect(me.features).toContain("generate_image");
      expect(me.options.imageModels.default).toBe("gpt-image-2");
    });

    it("gives media from before sign-in to the legacy owner", async () => {
      const { jar } = await signIn(base, ALEX);
      const items = (await body(await api(jar, "/media?query=legacy"))).items;
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ prompt: "legacy fox", channel: null });
    });

    it("needs the CSRF token and a same-origin Origin for changes", async () => {
      const { jar } = await signIn(base, ALEX);
      const noToken = await api(jar, "/images/generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "x" }),
      });
      expect(noToken.status).toBe(403);
      const foreign = await send(jar, "POST", "/images/generate", { prompt: "x" }, { Origin: "https://evil.example" });
      expect(foreign.status).toBe(403);
    });

    it("records web and MCP items with the same metadata in one library", async () => {
      const { jar } = await signIn(base, ALEX);
      const web = await send(jar, "POST", "/images/generate", { prompt: "web fox", quality: "low" });
      expect(web.status).toBe(201);
      const webImage = (await body(web)).images[0];
      expect(webImage).toMatchObject({ channel: "web", client: null, tool: "generate_image", model: "gpt-image-2" });
      expect(webImage.usage.output_tokens).toBeGreaterThan(0);
      expect(webImage.duration_ms).toBeGreaterThanOrEqual(0);
      expect(webImage.cost_usd).toBeGreaterThan(0);
      expect(webImage.params).toMatchObject({ size: "1024x1024", quality: "low", format: "png", n: 1 });

      const mcpImage = summary(await call("generate_image", { prompt: "mcp fox", quality: "low" })).images[0];
      expect(mcpImage).toMatchObject({ channel: "mcp", client: "Claude", tool: "generate_image" });

      const all = (await body(await api(jar, "/media?kind=image"))).items.map((item: { id: string }) => item.id);
      expect(all).toEqual(expect.arrayContaining([webImage.id, mcpImage.id]));
      const onlyMcp = (await body(await api(jar, "/media?channel=mcp"))).items;
      expect(onlyMcp.every((item: { channel: string }) => item.channel === "mcp")).toBe(true);
      expect(onlyMcp.map((item: { id: string }) => item.id)).toContain(mcpImage.id);

      // MCP sees the web item too, and can edit it.
      const listed = summary(await call("list_media", { query: "web fox" }));
      expect(listed.items.map((item: { id: string }) => item.id)).toContain(webImage.id);
      const edited = await send(jar, "POST", "/images/edit", { prompt: "hat", images: [{ media_id: mcpImage.id }] });
      expect(edited.status).toBe(201);
      const editedImage = (await body(edited)).images[0];
      const detail = await body(await api(jar, `/media/${editedImage.id}`));
      expect(detail.parents.map((item: { id: string }) => item.id)).toEqual([mcpImage.id]);
      const parent = await body(await api(jar, `/media/${mcpImage.id}`));
      expect(parent.children.map((item: { id: string }) => item.id)).toContain(editedImage.id);
    });

    it("uploads, speaks and transcribes from the web", async () => {
      const { jar } = await signIn(base, ALEX);
      const uploaded = await api(jar, "/uploads", {
        method: "POST",
        headers: { "Content-Type": "audio/mpeg", "X-CSRF-Token": await csrfOf(base, jar) },
        body: Buffer.from("ID3\x04\0\0\0\0\0\0fake", "latin1"),
      });
      expect(uploaded.status).toBe(201);
      const audio = (await body(uploaded)).item;
      expect(audio).toMatchObject({ kind: "audio", mime: "audio/mpeg", source: "input", channel: "web" });
      const transcribed = await send(jar, "POST", "/transcriptions", { audio: { media_id: audio.id }, language: "de" });
      expect(transcribed.status).toBe(201);
      const result = await body(transcribed);
      expect(result.text).toMatch(/fake transcription/);
      expect(result.transcript).toMatchObject({ kind: "text", tool: "transcribe_audio", parents: [audio.id] });
      const detail = await body(await api(jar, `/media/${result.transcript.id}`));
      expect(detail.text).toMatch(/fake transcription/);

      const speech = await send(jar, "POST", "/speech", { text: "Hello", voice: "nova" });
      expect(speech.status).toBe(201);
      expect((await body(speech)).audio).toMatchObject({ kind: "audio", source: "speech", usage: { characters: 5 } });

      const rejected = await api(jar, "/uploads", {
        method: "POST",
        headers: { "X-CSRF-Token": await csrfOf(base, jar) },
        body: "<html>",
      });
      expect(rejected.status).toBe(400);
    });

    it("keeps each user's library private", async () => {
      const alex = (await signIn(base, ALEX)).jar;
      const bea = (await signIn(base, BEA)).jar;
      const mine = (await body(await send(alex, "POST", "/images/generate", { prompt: "private fox" }))).images[0];
      expect((await api(bea, `/media/${mine.id}`)).status).toBe(404);
      expect((await send(bea, "DELETE", `/media/${mine.id}`)).status).toBe(404);
      expect((await body(await api(bea, "/media"))).items.map((item: { id: string }) => item.id)).not.toContain(
        mine.id,
      );
      const beaEdit = await send(bea, "POST", "/images/edit", { prompt: "x", images: [{ media_id: mine.id }] });
      expect(beaEdit.status).toBe(400);

      const beaToken = await mcpToken(BEA, "Claude Code");
      expect((await call("get_media", { id: mine.id }, beaToken)).isError).toBe(true);
      const viaMcp = await call("edit_image", { prompt: "x", images: [{ media_id: mine.id }] }, beaToken);
      expect(viaMcp.content[0].text).toMatch(/does not exist/);
      // A signed link still works for anyone holding it, as before.
      expect((await fetch(mine.url)).status).toBe(200);
    });

    it("shows usage per user and the shared limits", async () => {
      const { jar } = await signIn(base, ALEX);
      const usage = await body(await api(jar, "/usage"));
      expect(usage.dailyLimitUsd).toBe(1);
      expect(usage.mine.monthUsd).toBeGreaterThan(0);
      const me = usage.byUser.find((row: { me: boolean }) => row.me);
      expect(me).toMatchObject({ name: "Alex Example" });
      const mcpUsage = summary(await call("get_usage", {}));
      expect(mcpUsage.mine.monthUsd).toBeGreaterThan(0);
      expect(mcpUsage.byUser).toBeUndefined();
    });

    it("lists and revokes MCP connections", async () => {
      const { jar } = await signIn(base, ALEX);
      const token = await mcpToken(ALEX, "Revoke me");
      expect((await rpc(token, "tools/list")).status).toBe(200);
      const { connections } = await body(await api(jar, "/connections"));
      const connection = connections.find((entry: { clientName: string }) => entry.clientName === "Revoke me");
      expect(connection).toBeTruthy();
      const bea = (await signIn(base, BEA)).jar;
      expect((await send(bea, "DELETE", `/connections/${connection.id}`)).status).toBe(404);
      expect((await send(jar, "DELETE", `/connections/${connection.id}`)).status).toBe(204);
      expect((await rpc(token, "tools/list")).status).toBe(401);
    });

    it("signs out", async () => {
      const { jar } = await signIn(base, ALEX);
      const csrf = await csrfOf(base, jar);
      const out = await fetch(`${base}/app/logout`, {
        method: "POST",
        redirect: "manual",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: jar.header(), Origin: base },
        body: new URLSearchParams({ csrf }),
      });
      expect(out.status).toBe(303);
      expect((await api(jar, "/me")).status).toBe(401);
    });
  });
});

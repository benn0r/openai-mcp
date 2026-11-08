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
import { OpenAIClient } from "../../src/openai.js";
import { enabledTools } from "../../src/policy.js";
import { PNG_B64, startFakeOpenAI, type FakeOpenAI } from "../support/fake-openai.mjs";

const KEY = "unit-test-access-key-0123456789abcdef";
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

  beforeAll(async () => {
    fake = await startFakeOpenAI();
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
    const config = loadConfig({
      PUBLIC_URL: "http://127.0.0.1",
      MCP_ACCESS_KEY: KEY,
      OPENAI_API_KEY: "sk-test-not-real",
      OPENAI_BASE_URL: fake.url,
      OPENAI_MCP_DAILY_LIMIT_USD: "1",
    });
    const db = new DatabaseSync(":memory:");
    budget = new Budget(db, { dailyUsd: config.dailyLimitUsd, monthlyUsd: config.monthlyLimitUsd });
    const library = new Library({
      db,
      dir: join(dir, "media"),
      keyPath: join(dir, "link.key"),
      publicUrl: config.publicUrl,
      retentionDays: 30,
      linkTtlSeconds: 3600,
    });
    http = await new Promise<HttpServer>((resolve) => {
      const server = createApp({
        config,
        provider: new OpenAIOAuthProvider({
          publicUrl: config.publicUrl,
          accessKey: KEY,
          store: new GrantStore(":memory:"),
        }),
        tools: {
          config,
          openai: new OpenAIClient(config.openai),
          library,
          budget,
          allowed: enabledTools({ OPENAI_MCP_ENABLE_DELETE_MEDIA: "true" }),
          fetchLookup: testLookup,
        },
      }).listen(0, "127.0.0.1", () => resolve(server));
    });
    base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    http.close();
    files.close();
    await fake.close();
  });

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
  const call = async (name: string, args: Record<string, unknown>) =>
    (await body(await rpc(KEY, "tools/call", { name, arguments: args }))).result;
  const summary = (result: any) => JSON.parse(result.content[0].text);
  // Links point at PUBLIC_URL (no port); fetch them from the test server instead.
  const local = (url: string) => base + new URL(url).pathname + new URL(url).search;

  it("serves health without authentication", async () => {
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(await body(res)).toEqual({ status: "ok" });
  });

  it("answers unauthenticated MCP requests with a resource metadata challenge", async () => {
    const res = await rpc("", "tools/list");
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(
      'resource_metadata="http://127.0.0.1/.well-known/oauth-protected-resource/mcp"',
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
      issuer: "http://127.0.0.1",
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: ["openai"],
    });
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const prm = await body(await fetch(base + path));
      expect(prm).toMatchObject({ resource: "http://127.0.0.1/mcp", authorization_servers: ["http://127.0.0.1"] });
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

  it("completes the OAuth flow with consent, PKCE and refresh", async () => {
    const reg = await fetch(`${base}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: [CALLBACK], client_name: "Claude", token_endpoint_auth_method: "none" }),
    });
    expect(reg.status).toBe(201);
    const client = await body(reg);

    const verifier = "x".repeat(50);
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const authorize = new URL(`${base}/authorize`);
    for (const [k, v] of Object.entries({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: CALLBACK,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "abc",
      resource: "http://127.0.0.1/mcp",
    })) {
      authorize.searchParams.set(k, v);
    }
    const auth = await fetch(authorize, { redirect: "manual" });
    expect(auth.status).toBe(302);
    const consentUrl = new URL(auth.headers.get("location")!);
    const consentPath = `${base}${consentUrl.pathname}${consentUrl.search}`;

    const page = await fetch(consentPath);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("form-action 'self' https://claude.ai");
    const html = await page.text();
    expect(html).toContain("Claude");
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1];
    const cookie = page.headers.get("set-cookie")!.split(";")[0];

    const post = (form: Record<string, string>, headers: Record<string, string> = {}) =>
      fetch(consentPath, {
        method: "POST",
        redirect: "manual",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookie, ...headers },
        body: new URLSearchParams(form),
      });
    expect((await post({ csrf: "forged", decision: "allow", key: KEY })).status).toBe(403);
    expect((await post({ csrf, decision: "allow", key: KEY }, { Origin: "https://evil.example" })).status).toBe(403);
    expect(page.headers.get("referrer-policy")).toBe("same-origin");
    expect((await post({ csrf: "forged", decision: "allow", key: KEY }, { Origin: "null" })).status).toBe(403);
    expect((await post({ csrf, decision: "allow", key: "wrong" }, { Origin: "null" })).status).toBe(401);
    const approved = await post({ csrf, decision: "allow", key: KEY }, { Origin: "http://127.0.0.1" });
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
      resource: "http://127.0.0.1/mcp",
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
});

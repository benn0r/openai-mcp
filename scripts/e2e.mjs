// End-to-end check against a running container (with the fake OpenAI API and the mock OpenID provider): 401
// challenge, discovery, the complete OAuth flow (DCR, authorize, sign-in, consent, PKCE token exchange, refresh
// rotation), the tool list, an image generation, its signed link, a direct upload, the refusal of internal URLs,
// and the web app: its page, its API and the shared library of MCP and web items.
// Usage: BASE_URL=http://127.0.0.1:8080 node scripts/e2e.mjs [--save-state FILE | --check-state FILE]
// --save-state stores a further access token and a media link; --check-state verifies both (after a restart).
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { authorize, csrfOf, signIn } from "../tests/support/session.mjs";

const base = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const callback = "https://claude.ai/api/mcp/auth_callback";
const user = { name: "E2E Example", email: "e2e@example.com" };

const EXPECTED_TOOLS = [
  "create_upload",
  "edit_image",
  "generate_image",
  "get_media",
  "get_usage",
  "list_media",
  "text_to_speech",
  "transcribe_audio",
];

function step(name) {
  console.log(`ok - ${name}`);
}

async function rpc(token, method, params = {}, id = 1) {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  return res;
}

async function rpcResult(token, method, params) {
  const res = await rpc(token, method, params);
  assert.equal(res.status, 200, `${method} returned ${res.status}`);
  const body = await res.json();
  assert.ok(!body.error, `${method} failed: ${JSON.stringify(body.error)}`);
  return body.result;
}

let lastImage;

async function checkTools(token, label) {
  const init = await rpcResult(token, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "e2e", version: "1" },
  });
  assert.equal(init.serverInfo.name, "openai-mcp");
  assert.match(init.instructions ?? "", /media library/);
  const { tools } = await rpcResult(token, "tools/list", {});
  const names = tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, EXPECTED_TOOLS, `${label}: unexpected tool set ${names.join(", ")}`);
  const refused = await rpcResult(token, "tools/call", { name: "delete_media", arguments: { id: "img_x" } });
  assert.equal(refused.isError, true, "delete_media must not be callable by default");

  // The fake API answers; the prompt must not show up in the log (checked by the caller).
  const generated = await rpcResult(token, "tools/call", {
    name: "generate_image",
    arguments: { prompt: "e2e-secret-prompt", quality: "low" },
  });
  assert.ok(!generated.isError, `generate_image failed: ${JSON.stringify(generated.content)}`);
  assert.equal(generated.content[1].type, "image");
  const image = JSON.parse(generated.content[0].text).images[0];
  const download = await fetch(image.url);
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("content-type"), "image/png");
  const forged = new URL(image.url);
  forged.searchParams.set("sig", "A".repeat(43));
  assert.equal((await fetch(forged)).status, 404);
  lastImage = image;

  // Direct upload: a signed single-use URL takes the raw file and returns a media id that edit_image accepts.
  const png = Buffer.from(await (await fetch(image.url)).arrayBuffer());
  const ticket = JSON.parse(
    (await rpcResult(token, "tools/call", { name: "create_upload", arguments: {} })).content[0].text,
  );
  const uploaded = await fetch(ticket.upload_url, { method: "PUT", body: png });
  assert.equal(uploaded.status, 201, `upload returned ${uploaded.status}`);
  const { media_id: uploadedId } = await uploaded.json();
  assert.equal((await fetch(ticket.upload_url, { method: "PUT", body: png })).status, 404, "upload URL reused");
  const edited = await rpcResult(token, "tools/call", {
    name: "edit_image",
    arguments: { prompt: "e2e-secret-prompt", quality: "low", inline: false, images: [{ media_id: uploadedId }] },
  });
  assert.ok(!edited.isError, `edit_image of an upload failed: ${JSON.stringify(edited.content)}`);

  const internal = await rpcResult(token, "tools/call", {
    name: "edit_image",
    arguments: { prompt: "x", images: [{ url: `${base}/health` }] },
  });
  assert.equal(internal.isError, true, "loopback URLs must be refused");
  assert.match(internal.content[0].text, /non-public/);
  const usage = JSON.parse(
    (await rpcResult(token, "tools/call", { name: "get_usage", arguments: {} })).content[0].text,
  );
  assert.ok(usage.todayUsd > 0);
  step(`${label}: initialize, tools/list, generate_image, signed link, upload and refused calls`);
}

if (process.argv[2] === "--check-state") {
  const saved = JSON.parse(readFileSync(process.argv[3], "utf8"));
  const res = await rpc(saved.token, "tools/list");
  assert.equal(res.status, 200, "OAuth grant did not survive the restart");
  step("OAuth grant persisted across restart");
  assert.equal((await fetch(saved.image.url)).status, 200, "media link did not survive the restart");
  const got = await rpcResult(saved.token, "tools/call", { name: "get_media", arguments: { id: saved.image.id } });
  assert.ok(!got.isError);
  step("media and links persisted across restart");
  process.exit(0);
}

const health = await fetch(`${base}/health`);
assert.equal(health.status, 200);
step("health");

const unauth = await rpc("", "tools/list");
assert.equal(unauth.status, 401);
const challenge = unauth.headers.get("www-authenticate") ?? "";
assert.match(challenge, /^Bearer /);
assert.match(challenge, /resource_metadata="[^"]+\/\.well-known\/oauth-protected-resource\/mcp"/);
step("unauthenticated /mcp is 401 with WWW-Authenticate");

const prm = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
const as = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
assert.equal(prm.resource, `${as.issuer}/mcp`);
assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
step("discovery metadata");

async function grant(clientName) {
  const reg = await fetch(`${base}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: [callback],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  assert.equal(reg.status, 201);
  const client = await reg.json();
  assert.equal(client.token_endpoint_auth_method, "none");
  const badReg = await fetch(`${base}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris: ["http://evil.example/cb"] }),
  });
  assert.equal(badReg.status, 400);
  step("dynamic client registration");

  const verifier = randomBytes(48).toString("base64url");
  const codeChallenge = createHash("sha256").update(verifier).digest("base64url");
  const authorizeUrl = new URL(`${base}/authorize`);
  for (const [name, value] of Object.entries({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: callback,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    state: "e2e-state",
    scope: "openai",
    resource: prm.resource,
  })) {
    authorizeUrl.searchParams.set(name, value);
  }
  const params = Object.fromEntries(authorizeUrl.searchParams);
  const denied = await authorize(base, user, params, "deny");
  assert.equal(new URL(denied.location).searchParams.get("error"), "access_denied");
  const { html, location } = await authorize(base, user, params, "allow");
  assert.ok(html.includes(clientName));
  assert.ok(html.includes(user.name));
  const redirect = new URL(location);
  assert.equal(`${redirect.origin}${redirect.pathname}`, callback);
  assert.equal(redirect.searchParams.get("state"), "e2e-state");
  const code = redirect.searchParams.get("code");
  assert.ok(code);
  step("authorize and consent");

  const token = (form) =>
    fetch(`${base}/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: client.client_id, ...form }),
    });
  const issued = await token({
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    redirect_uri: callback,
    resource: prm.resource,
  });
  assert.equal(issued.status, 200);
  const tokens = await issued.json();
  assert.equal(tokens.token_type, "Bearer");
  assert.equal(tokens.expires_in, 3600);
  assert.ok(tokens.refresh_token);
  return { client, tokens, token };
}

const { tokens, token } = await grant("E2E client");
step("token exchange with PKCE");

const refreshed = await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token });
assert.equal(refreshed.status, 200);
const rotated = await refreshed.json();
assert.notEqual(rotated.refresh_token, tokens.refresh_token);
step("refresh token rotation");

await checkTools(rotated.access_token, "OAuth token");

// The web app: its page, the API, and MCP and web items side by side in the user's library.
const appPage = await fetch(`${base}/app/library`, { headers: { Accept: "text/html" } });
assert.equal(appPage.status, 200);
assert.match(await appPage.text(), /<div id="root">/);
assert.match(appPage.headers.get("content-security-policy") ?? "", /script-src 'self'/);
const { jar } = await signIn(base, user);
const api = (path, init = {}) =>
  fetch(`${base}/api${path}`, { ...init, headers: { Cookie: jar.header(), ...init.headers } });
const csrf = await csrfOf(base, jar);
const made = await api("/images/generate", {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
  body: JSON.stringify({ prompt: "e2e-secret-prompt from the web", quality: "low" }),
});
assert.equal(made.status, 201);
const library = (await (await api("/media?kind=image")).json()).items;
assert.ok(library.some((item) => item.channel === "web"));
const fromMcp = library.find((item) => item.id === lastImage.id);
assert.ok(fromMcp, "MCP image missing from the web library");
assert.equal(fromMcp.channel, "mcp");
assert.equal(fromMcp.client, "E2E client");
assert.ok(fromMcp.usage && fromMcp.duration_ms !== null);
const connections = (await (await api("/connections")).json()).connections;
assert.ok(connections.some((connection) => connection.clientName === "E2E client"));
step("web app: page, sign-in, API and shared library");

const replay = await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token });
assert.equal(replay.status, 400);
assert.equal((await rpc(rotated.access_token, "tools/list")).status, 401);
step("refresh replay revokes the grant");

if (process.argv[2] === "--save-state") {
  const extra = await grant("E2E persistence client");
  writeFileSync(process.argv[3], JSON.stringify({ token: extra.tokens.access_token, image: lastImage }), {
    mode: 0o600,
  });
  step("saved a further grant and a media link for the restart check");
}

console.log("e2e passed");

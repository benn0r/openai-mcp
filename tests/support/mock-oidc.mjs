// Fictional OpenID provider (a stand-in for PocketID) for tests, local development and the container test.
// Never use it in production: it signs in anyone as whatever identity is posted and does not sign its ID tokens.
import { createHash, randomBytes } from "node:crypto";
import http from "node:http";

export const CLIENT_ID = "openai-dev";
export const CLIENT_SECRET = "dev-secret";

const escape = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const json = (res, status, value) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(value));
};
const readBody = async (req) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return new URLSearchParams(Buffer.concat(chunks).toString());
};
const jwt = (claims) => {
  const part = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
  return `${part({ alg: "none", typ: "JWT" })}.${part(claims)}.unsigned`;
};

/** Starts the provider on 127.0.0.1 (port 0 picks a free one). */
export function startMockOidc(port = 0) {
  const codes = new Map();
  let issuer = "";
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, issuer);
    if (url.pathname === "/.well-known/openid-configuration") {
      return json(res, 200, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
      });
    }
    if (url.pathname === "/authorize" && req.method === "GET") {
      const q = Object.fromEntries(url.searchParams);
      if (q.client_id !== CLIENT_ID) return json(res, 400, { error: "unknown client" });
      const hidden = ["redirect_uri", "state", "nonce", "code_challenge"]
        .map((name) => `<input type="hidden" name="${name}" value="${escape(q[name])}">`)
        .join("");
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(`<!doctype html><meta name="viewport" content="width=device-width"><title>Mock sign-in</title>
<body style="font:16px system-ui;max-width:24rem;margin:10vh auto"><h1>Mock identity provider</h1>
<p>Development only. Sign in as:</p><form method="post">${hidden}
<p><label>Name<br><input name="name" value="Alex Example"></label></p>
<p><label>E-mail<br><input name="email" value="alex@example.com"></label></p>
<button type="submit">Sign in</button></form></body>`);
    }
    if (url.pathname === "/authorize" && req.method === "POST") {
      const form = await readBody(req);
      const code = randomBytes(16).toString("hex");
      const email = form.get("email") || "alex@example.com";
      codes.set(code, {
        redirectUri: form.get("redirect_uri"),
        nonce: form.get("nonce"),
        challenge: form.get("code_challenge"),
        user: { sub: `mock-${email}`, email, email_verified: true, name: form.get("name") || email },
      });
      const target = new URL(form.get("redirect_uri"));
      target.searchParams.set("code", code);
      target.searchParams.set("state", form.get("state") || "");
      target.searchParams.set("iss", issuer);
      res.writeHead(303, { location: target.href });
      return res.end();
    }
    if (url.pathname === "/token" && req.method === "POST") {
      const form = await readBody(req);
      const basic = req.headers.authorization?.replace(/^Basic /, "");
      const [id, secret] = basic
        ? Buffer.from(basic, "base64").toString().split(":").map(decodeURIComponent)
        : [form.get("client_id"), form.get("client_secret")];
      if (id !== CLIENT_ID || secret !== CLIENT_SECRET) return json(res, 401, { error: "invalid_client" });
      const entry = codes.get(form.get("code"));
      codes.delete(form.get("code"));
      const challenge = createHash("sha256")
        .update(form.get("code_verifier") || "")
        .digest("base64url");
      if (!entry || entry.redirectUri !== form.get("redirect_uri") || entry.challenge !== challenge) {
        return json(res, 400, { error: "invalid_grant" });
      }
      const now = Math.floor(Date.now() / 1000);
      const idToken = jwt({ iss: issuer, aud: CLIENT_ID, iat: now, exp: now + 300, nonce: entry.nonce, ...entry.user });
      return json(res, 200, { access_token: "mock", token_type: "Bearer", expires_in: 300, id_token: idToken });
    }
    json(res, 404, { error: "not_found" });
  });
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      issuer = `http://127.0.0.1:${server.address().port}`;
      resolve({ issuer, close: () => new Promise((done) => server.close(() => done())) });
    });
  });
}

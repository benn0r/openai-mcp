// Browser check of the consent page against a running container: Chromium submits the real form, so the
// Origin, Referrer-Policy, CSRF cookie and CSP form-action behave exactly as they do for claude.ai users.
// The callback is a local loopback server: Playwright cannot intercept redirect hops, and the check must not
// contact any external host.
// Usage: BASE_URL=http://127.0.0.1:8080 ACCESS_KEY=... node scripts/browser-consent.mjs
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { chromium } from "playwright";

const base = process.env.BASE_URL ?? "http://127.0.0.1:8080";
const key = process.env.ACCESS_KEY;
assert.ok(key, "ACCESS_KEY is required");

let redirected;
const callbackServer = createServer((req, res) => {
  redirected = new URL(req.url, "http://127.0.0.1");
  res.writeHead(200, { "Content-Type": "text/plain" }).end("callback reached");
});
await new Promise((resolve) => callbackServer.listen(0, "127.0.0.1", resolve));
const callback = `http://127.0.0.1:${callbackServer.address().port}/callback`;

const browser = await chromium.launch();
try {
  const reg = await fetch(`${base}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      redirect_uris: [callback],
      client_name: "Browser check",
      token_endpoint_auth_method: "none",
    }),
  });
  assert.equal(reg.status, 201);
  const client = await reg.json();

  const verifier = randomBytes(48).toString("base64url");
  const authorizeUrl = new URL(`${base}/authorize`);
  for (const [name, value] of Object.entries({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: callback,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    state: "browser-state",
    scope: "openai",
  })) {
    authorizeUrl.searchParams.set(name, value);
  }

  const page = await browser.newPage();
  const submit = async (value) => {
    await page.getByLabel(/access key/i).fill(value);
    const [response] = await Promise.all([
      page.waitForResponse((r) => r.request().method() === "POST" && r.url().startsWith(`${base}/oauth/consent`)),
      page.getByRole("button", { name: /allow/i }).click(),
    ]);
    return response;
  };

  await page.goto(authorizeUrl.toString());
  const rejected = await submit("wrong-key");
  assert.equal(rejected.status(), 401, "a wrong key must reach the key check, not fail the CSRF check");
  assert.equal(redirected, undefined);
  console.log("ok - wrong key is rejected in the browser");

  const approved = await submit(key);
  assert.equal(approved.status(), 303);
  await page.waitForURL(`${callback}**`);
  assert.ok(redirected, "consent did not redirect to the callback");
  assert.equal(redirected.searchParams.get("state"), "browser-state");
  assert.ok(redirected.searchParams.get("code"));
  console.log("ok - browser consent redirects to the callback with a code");
} finally {
  await browser.close();
  callbackServer.close();
}

// Browser check of sign-in and the consent page against a running container: Chromium signs in at the mock
// OpenID provider and submits the real consent form, so the session cookie, Origin, Referrer-Policy, CSRF token
// and CSP form-action behave exactly as they do for claude.ai users. It then opens the web app's library.
// The callback is a local loopback server: Playwright cannot intercept redirect hops, and the check must not
// contact any external host.
// Usage: BASE_URL=http://127.0.0.1:8080 node scripts/browser-consent.mjs
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { chromium } from "playwright";

const base = process.env.BASE_URL ?? "http://127.0.0.1:8080";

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
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  await page.goto(authorizeUrl.toString());
  // Signed out: the consent page sends the browser to the identity provider first.
  await page.getByLabel("Name").fill("Browser Example");
  await page.getByLabel("E-mail").fill("browser@example.com");
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByText("Browser check").first().waitFor();
  assert.ok(new URL(page.url()).pathname.endsWith("/oauth/consent"), `expected the consent page, got ${page.url()}`);
  console.log("ok - signed in at the identity provider and returned to the consent page");

  const [approved] = await Promise.all([
    page.waitForResponse((r) => r.request().method() === "POST" && r.url().includes("/oauth/consent")),
    page.getByRole("button", { name: /allow/i }).click(),
  ]);
  assert.equal(approved.status(), 303);
  await page.waitForURL(`${callback}**`);
  assert.ok(redirected, "consent did not redirect to the callback");
  assert.equal(redirected.searchParams.get("state"), "browser-state");
  assert.ok(redirected.searchParams.get("code"));
  console.log("ok - browser consent redirects to the callback with a code");

  // The same session opens the web app.
  await page.goto(`${base}/app/library`);
  await page.getByRole("link", { name: "Library" }).waitFor();
  await page.getByText("Browser Example").waitFor();
  assert.deepEqual(errors, [], `page errors: ${errors.join("; ")}`);
  console.log("ok - web app loads for the signed-in user without errors");
} finally {
  await browser.close();
  callbackServer.close();
}

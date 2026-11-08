/** Express application: discovery, OAuth endpoints, consent page, /health, signed /media links and /mcp. */
import express, { type NextFunction, type Request, type Response } from "express";
import { authorizationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/authorize.js";
import { tokenHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/token.js";
import { clientRegistrationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/register.js";
import { revocationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/revoke.js";
import { metadataHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/metadata.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { LOOPBACK_HOSTS, type AppConfig } from "./config.js";
import { log } from "./log.js";
import { sniffAudio, sniffImage } from "./media.js";
import { OpenAIOAuthProvider, SCOPE, newSecret, safeEqual } from "./oauth/provider.js";
import { digest } from "./oauth/store.js";
import { createMcpServer, type ToolDeps } from "./tools.js";

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface AppDeps {
  config: Pick<AppConfig, "publicUrl" | "extraAllowedHosts" | "trustProxy">;
  provider: OpenAIOAuthProvider;
  tools: ToolDeps;
}

/** Hostname of a Host header value (port stripped, IPv6 brackets kept). */
export function hostnameOf(host: string): string {
  const value = host.trim().toLowerCase();
  if (value.startsWith("[")) return value.slice(0, value.indexOf("]") + 1);
  return value.split(":")[0] ?? "";
}

export function allowedHostnames(publicUrl: string, extra: string[] = []): Set<string> {
  return new Set([new URL(publicUrl).hostname.toLowerCase(), ...LOOPBACK_HOSTS, ...extra.map(hostnameOf)]);
}

/** DNS-rebinding protection: the Host header must name this server. */
export function hostAllowed(host: string | undefined, allowed: Set<string>): boolean {
  return Boolean(host) && allowed.has(hostnameOf(host!));
}

/** Browsers send Origin; it must be our public origin or a loopback origin. Absent Origin is allowed. */
export function originAllowed(origin: string | undefined, publicUrl: string): boolean {
  if (origin === undefined) return true;
  if (origin === new URL(publicUrl).origin) return true;
  try {
    const url = new URL(origin);
    return (url.protocol === "http:" || url.protocol === "https:") && LOOPBACK_HOSTS.includes(url.hostname);
  } catch {
    return false;
  }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function readCookie(req: Request, name: string): string {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return "";
}

function consentHeaders(res: Response, callbackOrigin?: string): void {
  // Chromium also applies form-action to the redirect that follows the POST, so the callback origin is allowed.
  const formAction = callbackOrigin ? `'self' ${callbackOrigin}` : "'self'";
  res.set({
    "Cache-Control": "no-store",
    // no-referrer would make browsers send `Origin: null` on the consent form POST.
    "Referrer-Policy": "same-origin",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`,
  });
}

function messagePage(res: Response, status: number, message: string): void {
  consentHeaders(res);
  res
    .status(status)
    .type("html")
    .send(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>OpenAI MCP</title></head><body><main><h1>OpenAI MCP</h1><p role="alert">${escapeHtml(message)}</p></main></body></html>`,
    );
}

export function renderConsent(clientName: string, redirectUri: string, csrf: string, error?: string): string {
  const alert = error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect OpenAI MCP</title>
<style>
body{font:17px/1.5 system-ui,sans-serif;background:#f6f6f3;color:#1f2420;margin:0}
main{max-width:34rem;margin:6vh auto;padding:1.5rem;background:#fff;border:1px solid #d8d8d0;border-radius:8px}
label{display:block;font-weight:600;margin-top:1rem}
input{box-sizing:border-box;width:100%;font:inherit;padding:.6rem;margin:.4rem 0;border:1px solid #767676;border-radius:4px}
button{font:inherit;padding:.6rem 1.1rem;margin:.6rem .4rem 0 0;border-radius:4px;border:1px solid #1f2420;cursor:pointer}
button[value=allow]{background:#1f4d2e;color:#fff}
.uri{overflow-wrap:anywhere;font-family:ui-monospace,monospace;font-size:.9em}
.error{color:#9b1c1c;font-weight:600}
@media (prefers-color-scheme:dark){body{background:#151816;color:#e8e8e3}main{background:#1f2420;border-color:#3a3f3b}input{background:#151816;color:#e8e8e3}button{background:#2a302c;color:#e8e8e3;border-color:#e8e8e3}}
</style>
</head>
<body>
<main>
<h1>Connect OpenAI MCP</h1>
${alert}
<p><strong>${escapeHtml(clientName)}</strong> requests access to generate and edit images, create speech and transcribe audio with this server&#39;s OpenAI account, which costs money, and to read its media library. Only approve a connection you started yourself.</p>
<p>After approval you return to: <span class="uri">${escapeHtml(redirectUri)}</span></p>
<form method="post">
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<label for="key">Access key</label>
<input id="key" name="key" type="password" autocomplete="off" maxlength="512" aria-describedby="key-help">
<p id="key-help">The access key stays on this server; the client receives a separate, revocable token.</p>
<button type="submit" name="decision" value="allow">Allow access</button>
<button type="submit" name="decision" value="deny">Deny</button>
</form>
</main>
</body>
</html>`;
}

export function createApp({ config, provider, tools }: AppDeps): express.Express {
  const app = express();
  const publicUrl = provider.publicUrl;
  const allowed = allowedHostnames(publicUrl, config.extraAllowedHosts);
  app.disable("x-powered-by");
  app.set("trust proxy", config.trustProxy);

  app.use((req: Request, res: Response, next: NextFunction) => {
    const started = Date.now();
    // Never log the query string: it can carry codes and request IDs.
    const path = req.originalUrl.split("?")[0];
    res.on("finish", () => {
      if (path === "/health") return;
      log("info", "request", { method: req.method, path, status: res.statusCode, ms: Date.now() - started });
    });
    res.set("X-Content-Type-Options", "nosniff");
    next();
  });

  app.get("/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  app.use((req: Request, res: Response, next: NextFunction) => {
    if (!hostAllowed(req.headers.host, allowed)) {
      res.status(421).json({ error: "misdirected_request" });
      return;
    }
    next();
  });

  const asMetadata = {
    issuer: publicUrl,
    authorization_endpoint: `${publicUrl}/authorize`,
    token_endpoint: `${publicUrl}/token`,
    registration_endpoint: `${publicUrl}/register`,
    revocation_endpoint: `${publicUrl}/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [SCOPE],
    authorization_response_iss_parameter_supported: true,
  };
  const resourceMetadata = {
    resource: provider.resource,
    authorization_servers: [publicUrl],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ["header"],
    resource_name: "OpenAI MCP",
  };
  for (const path of ["/.well-known/oauth-authorization-server", "/.well-known/oauth-authorization-server/mcp"]) {
    app.use(path, metadataHandler(asMetadata as never));
  }
  for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
    app.use(path, metadataHandler(resourceMetadata as never));
  }

  app.use("/authorize", authorizationHandler({ provider }));
  app.use("/token", tokenHandler({ provider }));
  app.use(
    "/register",
    clientRegistrationHandler({ clientsStore: provider.clientsStore, clientSecretExpirySeconds: 0 }),
  );
  app.use("/revoke", revocationHandler({ provider }));

  const cookieName = (pending: string) => `openai_mcp_csrf_${digest(pending).slice(0, 16)}`;
  const secureCookie = publicUrl.startsWith("https://");

  app.get("/oauth/consent", (req, res) => {
    const pending = typeof req.query.request === "string" ? req.query.request : "";
    const view = provider.consentView(pending);
    if (!view) return messagePage(res, 400, "This authorization request expired. Start the connection again.");
    const csrf = newSecret();
    consentHeaders(res, new URL(view.redirectUri).origin);
    res.cookie(cookieName(pending), csrf, {
      httpOnly: true,
      secure: secureCookie,
      sameSite: "strict",
      path: "/oauth/consent",
      maxAge: 600_000,
    });
    res.type("html").send(renderConsent(view.clientName, view.redirectUri, csrf));
  });

  app.post("/oauth/consent", express.urlencoded({ extended: false, limit: "4kb" }), (req, res) => {
    const pending = typeof req.query.request === "string" ? req.query.request : "";
    const view = provider.consentView(pending);
    if (!view) return messagePage(res, 400, "This authorization request expired. Start the connection again.");
    const body = (req.body ?? {}) as Record<string, unknown>;
    const csrf = typeof body.csrf === "string" ? body.csrf : "";
    const cookie = readCookie(req, cookieName(pending));
    // Privacy settings can still turn the Origin into "null"; the CSRF token and SameSite cookie protect the form then.
    const origin = req.headers.origin;
    const originOk = origin === undefined || origin === "null" || origin === publicUrl;
    if (!csrf || !cookie || !safeEqual(csrf, cookie) || !originOk) {
      return messagePage(res, 403, "Invalid form submission. Reload the page and try again.");
    }
    const decision = typeof body.decision === "string" ? body.decision : "";
    const key = typeof body.key === "string" ? body.key : "";
    const result = provider.decideConsent(pending, decision, key);
    if (result.kind === "redirect") {
      log("info", "consent", { decision: decision === "allow" ? "allow" : "deny" });
      consentHeaders(res, new URL(view.redirectUri).origin);
      res.clearCookie(cookieName(pending), { path: "/oauth/consent" });
      return res.redirect(303, result.location);
    }
    if (result.status === 401) {
      log("warn", "consent rejected: invalid access key");
      consentHeaders(res, new URL(view.redirectUri).origin);
      return res
        .status(401)
        .type("html")
        .send(renderConsent(view.clientName, view.redirectUri, csrf, result.message));
    }
    return messagePage(res, result.status, result.message);
  });

  const bearer = requireBearerAuth({
    verifier: provider,
    resourceMetadataUrl: `${publicUrl}/.well-known/oauth-protected-resource/mcp`,
  });
  const originCheck = (req: Request, res: Response, next: NextFunction) => {
    if (!originAllowed(req.headers.origin, publicUrl)) {
      res.status(403).json({ jsonrpc: "2.0", error: { code: -32000, message: "Origin not allowed" }, id: null });
      return;
    }
    next();
  };

  // Signed, expiring download links for the media library. The signature is the credential, so links work in a
  // browser without a token; the query string is never logged.
  app.get("/media/:file", (req: Request, res: Response) => {
    const id = String(req.params.file).replace(/\.[a-z0-9]+$/, "");
    const exp = typeof req.query.exp === "string" ? req.query.exp : "";
    const sig = typeof req.query.sig === "string" ? req.query.sig : "";
    const record = tools.library.verifyLink(id, exp, sig);
    if (!record) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    const maxAge = Math.max(0, Number(exp) - Math.floor(Date.now() / 1000));
    res.set({
      "Content-Type": record.mime,
      "Content-Disposition": `inline; filename="${req.params.file}"`,
      "Cache-Control": `private, max-age=${maxAge}`,
      "Content-Security-Policy": "default-src 'none'; img-src 'self'; media-src 'self'; sandbox",
      "Referrer-Policy": "no-referrer",
      "Cross-Origin-Resource-Policy": "cross-origin",
    });
    res.send(tools.library.read(record));
  });

  // Direct uploads to a signed, single-use URL from create_upload (e.g. `curl -T photo.jpg "<url>"`). The
  // signature is checked before the body is read; the ticket is used up only by a file that was stored.
  const uploadTicket = (req: Request, res: Response, next: NextFunction) => {
    const exp = typeof req.query.exp === "string" ? req.query.exp : "";
    const sig = typeof req.query.sig === "string" ? req.query.sig : "";
    res.set("Cache-Control", "no-store");
    if (!tools.library.verifyUpload(String(req.params.id), exp, sig)) {
      res.status(404).json({ error: "not_found", message: "This upload URL is invalid, used or expired." });
      return;
    }
    next();
  };
  const uploadBody = express.raw({ type: () => true, limit: tools.config.maxInputBytes });
  const upload = (req: Request, res: Response) => {
    const data = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (data.length === 0) {
      res.status(400).json({ error: "invalid_request", message: "The request body is empty; send the file itself." });
      return;
    }
    const image = sniffImage(data);
    const audio = image ? undefined : sniffAudio(data);
    if (!image && !audio) {
      res.status(415).json({
        error: "unsupported_media_type",
        message: "Send a PNG, JPEG or WebP image or an mp3, mp4, m4a, wav, webm, ogg or flac file.",
      });
      return;
    }
    if (!tools.library.consumeUpload(String(req.params.id))) {
      res.status(404).json({ error: "not_found", message: "This upload URL is invalid, used or expired." });
      return;
    }
    const record = tools.library.add({
      kind: image ? "image" : "audio",
      mime: (image ?? audio)!,
      data,
      source: "input",
    });
    log("info", "upload", { kind: record.kind, bytes: record.bytes });
    res.status(201).json({ media_id: record.id, kind: record.kind, mime: record.mime, bytes: record.bytes });
  };
  app.put("/upload/:id", uploadTicket, uploadBody, upload);
  app.post("/upload/:id", uploadTicket, uploadBody, upload);

  // Inputs (images to edit, audio to transcribe) can arrive base64-encoded.
  app.post("/mcp", originCheck, bearer, express.json({ limit: "50mb" }), async (req, res) => {
    const server = createMcpServer(tools);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      log("error", "mcp request failed", { error: errorMessage(error) });
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
      }
    }
  });
  const notAllowed = (_req: Request, res: Response) => {
    res
      .status(405)
      .set("Allow", "POST")
      .json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Method not allowed (stateless server)" },
        id: null,
      });
  };
  app.get("/mcp", originCheck, bearer, notAllowed);
  app.delete("/mcp", originCheck, bearer, notAllowed);

  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: "not_found" });
  });
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status = (error as { status?: number }).status ?? 500;
    if (status >= 500) log("error", "unhandled error", { error: errorMessage(error) });
    if (res.headersSent) return;
    if (status === 413) res.status(413).json({ error: "too_large", message: "The file exceeds the size limit." });
    else res.status(status).json({ error: status >= 500 ? "server_error" : "invalid_request" });
  });
  return app;
}

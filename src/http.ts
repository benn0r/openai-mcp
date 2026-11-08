/**
 * Express application: discovery, OAuth endpoints, /health, signed /media links, direct /upload, /mcp, and the
 * web app with its sign-in pages (/app) and JSON API (/api).
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import express, { type NextFunction, type Request, type Response } from "express";
import { authorizationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/authorize.js";
import { tokenHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/token.js";
import { clientRegistrationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/register.js";
import { revocationHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/revoke.js";
import { metadataHandler } from "@modelcontextprotocol/sdk/server/auth/handlers/metadata.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createApiRouter } from "./api.js";
import { createAuthRouter, sessionMiddleware } from "./auth.js";
import { LOOPBACK_HOSTS, type AppConfig } from "./config.js";
import { log } from "./log.js";
import { sniffAudio, sniffImage } from "./media.js";
import { OpenAIOAuthProvider, SCOPE } from "./oauth/provider.js";
import type { OidcClient } from "./oidc.js";
import { InputError, type MediaService } from "./service.js";
import { createMcpServer } from "./tools.js";
import type { User, Users } from "./users.js";
import { WEB_BASE, WEB_HOME } from "./web-paths.js";

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface AppDeps {
  config: Pick<AppConfig, "publicUrl" | "extraAllowedHosts" | "trustProxy" | "oidc" | "legacyOwnerEmail" | "webRoot">;
  provider: OpenAIOAuthProvider;
  users: Users;
  oidc: OidcClient;
  service: MediaService;
  /** Enabled tools; the web app offers the same features. */
  allowed: Set<string>;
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

const DEFAULT_WEB_ROOT = join(dirname(fileURLToPath(import.meta.url)), "web");

export function createApp({ config, provider, users, oidc, service, allowed: features }: AppDeps): express.Express {
  const { library, budget } = service;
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
    const record = library.verifyLink(id, exp, sig);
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
    res.send(library.read(record));
  });

  // Direct uploads to a signed, single-use URL from create_upload (e.g. `curl -T photo.jpg "<url>"`). The
  // signature is checked before the body is read; the ticket is used up only by a file that was stored.
  const uploadTicket = (req: Request, res: Response, next: NextFunction) => {
    const exp = typeof req.query.exp === "string" ? req.query.exp : "";
    const sig = typeof req.query.sig === "string" ? req.query.sig : "";
    res.set("Cache-Control", "no-store");
    if (!library.verifyUpload(String(req.params.id), exp, sig)) {
      res.status(404).json({ error: "not_found", message: "This upload URL is invalid, used or expired." });
      return;
    }
    next();
  };
  const uploadBody = express.raw({ type: () => true, limit: service.config.maxInputBytes });
  const upload = (req: Request, res: Response) => {
    const data = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (data.length === 0) {
      res.status(400).json({ error: "invalid_request", message: "The request body is empty; send the file itself." });
      return;
    }
    // Check the type before using up the ticket, so that a wrong file can be replaced.
    if (!sniffImage(data) && !sniffAudio(data)) {
      res.status(415).json({
        error: "unsupported_media_type",
        message: "Send a PNG, JPEG or WebP image or an mp3, mp4, m4a, wav, webm, ogg or flac file.",
      });
      return;
    }
    const userId = library.consumeUpload(String(req.params.id));
    if (!userId) {
      res.status(404).json({ error: "not_found", message: "This upload URL is invalid, used or expired." });
      return;
    }
    let record;
    try {
      record = service.storeUpload({ userId, channel: "mcp", client: "upload" }, data);
    } catch (error) {
      if (!(error instanceof InputError)) throw error;
      res.status(415).json({ error: "unsupported_media_type", message: error.message });
      return;
    }
    log("info", "upload", { kind: record.kind, bytes: record.bytes });
    res.status(201).json({ media_id: record.id, kind: record.kind, mime: record.mime, bytes: record.bytes });
  };
  app.put("/upload/:id", uploadTicket, uploadBody, upload);
  app.post("/upload/:id", uploadTicket, uploadBody, upload);

  // Inputs (images to edit, audio to transcribe) can arrive base64-encoded.
  app.post("/mcp", originCheck, bearer, express.json({ limit: "50mb" }), async (req, res) => {
    const server = createMcpServer({ service, allowed: features });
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

  // ---- Web app: sign-in pages and consent (/app), JSON API (/api), single-page app (/app) ----

  /** Items and usage recorded before users existed go to the configured owner on their first verified sign-in. */
  const onLogin = (user: User, emailVerified: boolean) => {
    if (!config.legacyOwnerEmail || !emailVerified || user.email?.toLowerCase() !== config.legacyOwnerEmail) return;
    const media = library.claimUnowned(user.id);
    const usage = budget.claimUnowned(user.id);
    if (media || usage) log("info", "legacy media claimed", { media, usage });
  };

  app.get("/", (_req, res) => {
    res.redirect(302, WEB_HOME);
  });
  // Consent links issued before the move to /app.
  app.all("/oauth/consent", (req, res) => {
    res.redirect(307, `${WEB_BASE}${req.originalUrl}`);
  });
  app.use(WEB_BASE, createAuthRouter({ config, users, oidc, provider, onLogin }));
  app.use(
    "/api",
    sessionMiddleware(users, publicUrl),
    createApiRouter({ service, users, provider, allowed: features, publicUrl }),
  );

  const webRoot = config.webRoot ?? DEFAULT_WEB_ROOT;
  app.use(
    `${WEB_BASE}/assets`,
    express.static(join(webRoot, "assets"), { immutable: true, maxAge: "365d", index: false, fallthrough: false }),
  );
  app.get(["/favicon.svg", `${WEB_BASE}/favicon.svg`], (_req, res, next) => {
    res.set("Cache-Control", "public, max-age=86400");
    res.sendFile("favicon.svg", { root: webRoot, dotfiles: "deny" }, (error) => {
      if (error && !res.headersSent) next();
    });
  });
  const indexPath = join(webRoot, "index.html");
  let indexHtml: string | undefined;
  app.get(/^\/app(\/.*)?$/, (req, res, next) => {
    if (!req.accepts("html")) return next();
    indexHtml ??= existsSync(indexPath) ? readFileSync(indexPath, "utf8") : undefined;
    if (!indexHtml) return next();
    res.set({
      "Cache-Control": "no-cache",
      "Referrer-Policy": "same-origin",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy": [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self'",
        "img-src 'self' data: blob:",
        "media-src 'self' blob:",
        "connect-src 'self'",
        "font-src 'self'",
        "object-src 'none'",
        "frame-ancestors 'none'",
        "base-uri 'none'",
        "form-action 'self'",
      ].join("; "),
    });
    res.type("html").send(indexHtml);
  });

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

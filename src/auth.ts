/**
 * Server-rendered pages around authentication: OpenID sign-in (PocketID) and callback, sign-out and the OAuth
 * consent page for MCP clients. Every POST needs the session's CSRF token and a same-origin (or absent) Origin;
 * pages carry a strict CSP without scripts.
 */
import express, { type NextFunction, type Request, type Response } from "express";
import type { AppConfig } from "./config.js";
import { log } from "./log.js";
import { safeEqual, type OpenAIOAuthProvider } from "./oauth/provider.js";
import { LoginError, emailAllowed, safeReturnTo, type OidcClient } from "./oidc.js";
import { SESSION_TTL_MS, readCookie, sessionCookieName, type Session, type User, type Users } from "./users.js";
import { WEB_BASE, WEB_HOME } from "./web-paths.js";

export interface AuthDeps {
  config: Pick<AppConfig, "publicUrl" | "oidc" | "legacyOwnerEmail">;
  users: Users;
  oidc: OidcClient;
  provider: OpenAIOAuthProvider;
  /** Called after each sign-in, e.g. to give pre-user media to the legacy owner. */
  onLogin?: (user: User, emailVerified: boolean) => void;
}

export type WebRequest = Request & { web?: { session: Session; user: User } };

export const AUTH_STYLESHEET = `
:root{color-scheme:light dark;--bg:#f5f5f2;--card:#fff;--ink:#1d211f;--muted:#5c6460;--line:#dadcd6;--accent:#10a37f;--accent-ink:#fff}
@media (prefers-color-scheme:dark){:root{--bg:#121413;--card:#1b1e1c;--ink:#e8ebe9;--muted:#9aa39e;--line:#2d322f;--accent:#19c39a;--accent-ink:#06120e}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;padding:16px}
main{width:100%;max-width:30rem;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:28px}
h1{font-size:1.4rem;margin:0 0 .5rem}.brand{display:flex;gap:.5rem;align-items:center;font-weight:700;color:var(--accent);margin-bottom:1.25rem}
p{color:var(--muted)}strong{color:var(--ink)}.uri{font-family:ui-monospace,monospace;font-size:.85rem;word-break:break-all;color:var(--ink)}
.buttons{display:flex;gap:.75rem;margin-top:1.5rem;flex-wrap:wrap}
button,.button{font:inherit;padding:.6rem 1.1rem;border-radius:9px;border:1px solid var(--line);background:transparent;color:var(--ink);cursor:pointer;text-decoration:none;display:inline-block}
.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-ink);font-weight:600}
`;

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const BRAND = `<div class="brand"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M12 3l2.4 5.6L20 11l-5.6 2.4L12 19l-2.4-5.6L4 11l5.6-2.4z"/></svg>OpenAI</div>`;

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)} · OpenAI</title><link rel="stylesheet" href="${WEB_BASE}/static/auth.css"></head><body><main>${BRAND}${body}</main></body></html>`;
}

export function messagePage(title: string, message: string, link = { href: WEB_HOME, label: "Back to the app" }) {
  return page(
    title,
    `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p><div class="buttons"><a class="button" href="${escapeHtml(link.href)}">${escapeHtml(link.label)}</a></div>`,
  );
}

export function securityHeaders(res: Response, formTargets: string[] = []): void {
  // Chromium applies form-action to the redirect that follows a POST, so OAuth callback origins are allowed.
  const formAction = ["'self'", ...formTargets].join(" ");
  res.set({
    "Cache-Control": "no-store",
    // no-referrer would make browsers send `Origin: null` on form POSTs.
    "Referrer-Policy": "same-origin",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": `default-src 'none'; style-src 'self'; img-src 'self'; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`,
  });
}

/** Attaches the signed-in user (if any) to the request. */
export function sessionMiddleware(users: Users, publicUrl: string) {
  const cookieName = sessionCookieName(publicUrl);
  return (req: Request, _res: Response, next: NextFunction) => {
    const found = users.session(readCookie(req.headers.cookie, cookieName));
    if (found) (req as WebRequest).web = found;
    next();
  };
}

export function createAuthRouter({ config, users, oidc, provider, onLogin }: AuthDeps): express.Router {
  const router = express.Router();
  const publicUrl = config.publicUrl;
  const secure = publicUrl.startsWith("https://");
  const cookieName = sessionCookieName(publicUrl);

  const send = (res: Response, body: string, status = 200, formTargets: string[] = []) => {
    securityHeaders(res, formTargets);
    res.status(status).type("html").send(body);
  };
  const field = (req: Request, name: string): string => {
    const value = (req.body as Record<string, unknown> | undefined)?.[name];
    return typeof value === "string" ? value : "";
  };

  router.get("/static/auth.css", (_req, res) => {
    res.set("Cache-Control", "public, max-age=3600").type("css").send(AUTH_STYLESHEET);
  });

  const forms = express.urlencoded({ extended: false, limit: "8kb", parameterLimit: 20 });
  router.use(["/login", "/auth", "/logout", "/oauth"], forms, sessionMiddleware(users, publicUrl));

  // CSRF protection for every form POST: session token plus Origin check.
  router.use(["/logout", "/oauth"], (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== "POST") return next();
    const origin = req.headers.origin;
    // Privacy settings can turn the Origin into "null"; the CSRF token and SameSite cookie protect the form then.
    const originOk = origin === undefined || origin === "null" || origin === publicUrl;
    const web = (req as WebRequest).web;
    const token = field(req, "csrf");
    if (!originOk || !web || !token || !safeEqual(token, web.session.csrf)) {
      return send(res, messagePage("Session expired", "Reload the page and try again."), 403);
    }
    next();
  });

  router.get("/login", async (req, res, next) => {
    try {
      const returnTo = safeReturnTo(req.query.returnTo);
      if ((req as WebRequest).web) return res.redirect(303, returnTo);
      res.set("Cache-Control", "no-store");
      res.redirect(303, await oidc.begin(returnTo));
    } catch (error) {
      next(error);
    }
  });

  router.get("/auth/callback", async (req, res) => {
    try {
      const result = await oidc.complete(req.query as Record<string, unknown>);
      if (!emailAllowed(result.identity.email, result.emailVerified, config.oidc.allowedEmails)) {
        log("warn", "login refused: e-mail not allowed");
        return send(res, messagePage("Access denied", "This account is not allowed to use this server."), 403);
      }
      const user = users.upsert(result.identity);
      onLogin?.(user, result.emailVerified);
      const old = (req as WebRequest).web?.session;
      if (old) users.deleteSession(old);
      const { token } = users.createSession(user.id);
      res.cookie(cookieName, token, { httpOnly: true, secure, sameSite: "lax", path: "/", maxAge: SESSION_TTL_MS });
      log("info", "login");
      res.set("Cache-Control", "no-store");
      res.redirect(303, result.returnTo);
    } catch (error) {
      const message = error instanceof LoginError ? error.message : "Sign-in failed. Please try again.";
      if (!(error instanceof LoginError)) log("error", "login failed", { error: String(error) });
      send(res, messagePage("Sign-in failed", message), 400);
    }
  });

  router.post("/logout", (req, res) => {
    const web = (req as WebRequest).web;
    if (web) users.deleteSession(web.session);
    res.clearCookie(cookieName, { path: "/", secure, httpOnly: true, sameSite: "lax" });
    res.redirect(303, WEB_HOME);
  });

  // ---- OAuth consent for MCP clients ----

  const requireUser = (req: Request, res: Response, next: NextFunction) => {
    if ((req as WebRequest).web) return next();
    if (req.method === "GET") {
      return res.redirect(303, `${WEB_BASE}/login?returnTo=${encodeURIComponent(req.originalUrl)}`);
    }
    return send(res, messagePage("Signed out", "Please sign in again."), 401);
  };
  const expired = (res: Response) =>
    send(res, messagePage("Connect", "This authorization request expired. Start the connection again."), 400);

  router.get("/oauth/consent", requireUser, (req, res) => {
    const pending = typeof req.query.request === "string" ? req.query.request : "";
    const view = provider.consentView(pending);
    if (!view) return expired(res);
    const { session, user } = (req as WebRequest).web!;
    const body = `<h1>Connect ${escapeHtml(view.clientName)}</h1>
<p><strong>${escapeHtml(view.clientName)}</strong> requests access to generate and edit images, create speech and
transcribe audio with this server&#39;s OpenAI account, which costs money, and to read your media library, acting as
<strong>${escapeHtml(user.name)}</strong>. Everything it creates is saved in your library. Only approve a connection
you started yourself.</p>
<p>Returns to <span class="uri">${escapeHtml(view.redirectUri)}</span></p>
<p>You can disconnect it at any time under Connections in the app.</p>
<form method="post"><input type="hidden" name="csrf" value="${escapeHtml(session.csrf)}">
<div class="buttons"><button type="submit" name="decision" value="allow" class="primary">Allow access</button>
<button type="submit" name="decision" value="deny">Deny</button></div></form>`;
    send(res, page("Connect", body), 200, [new URL(view.redirectUri).origin]);
  });

  router.post("/oauth/consent", requireUser, (req, res) => {
    const pending = typeof req.query.request === "string" ? req.query.request : "";
    const view = provider.consentView(pending);
    if (!view) return expired(res);
    const decision = field(req, "decision");
    const result = provider.decideConsent(pending, decision, (req as WebRequest).web!.user.id);
    if (result.kind === "error") return send(res, messagePage("Connect", result.message), result.status);
    log("info", "consent", { decision: decision === "allow" ? "allow" : "deny" });
    securityHeaders(res, [new URL(view.redirectUri).origin]);
    res.redirect(303, result.location);
  });

  router.use(
    ["/login", "/auth", "/logout", "/oauth"],
    (error: unknown, _req: Request, res: Response, next: NextFunction) => {
      if (res.headersSent) return next(error);
      if (error instanceof LoginError) {
        log("warn", "login unavailable", { error: error.message });
        return send(res, messagePage("Sign-in unavailable", "The identity provider could not be reached."), 502);
      }
      next(error);
    },
  );

  return router;
}

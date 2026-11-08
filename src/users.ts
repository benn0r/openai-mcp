/**
 * Users signed in through the OpenID provider (PocketID), their web sessions and the OAuth grants (MCP
 * connections) they approved. Stored in oauth.db next to the grant tokens. Session cookies and grant families are
 * random; only SHA-256 hashes of session tokens are stored.
 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { newSecret } from "./oauth/provider.js";
import { digest } from "./oauth/store.js";

export const SESSION_TTL_MS = 30 * 86400_000;

export interface User {
  id: string;
  email: string | null;
  name: string;
}

export interface Identity {
  issuer: string;
  subject: string;
  email: string | null;
  name: string;
}

export interface Session {
  hash: string;
  userId: string;
  csrf: string;
}

export interface Connection {
  id: string;
  clientName: string;
  createdAt: string;
  lastUsedAt: string | null;
}

type Row = Record<string, unknown>;
const str = (value: unknown) => (value === null || value === undefined ? null : String(value));
const iso = (ms: unknown) => (ms === null || ms === undefined ? null : new Date(Number(ms)).toISOString());

/** Last-used times are written at most this often per credential. */
const TOUCH_INTERVAL_MS = 300_000;

export class Users {
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number = () => Date.now(),
  ) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, issuer TEXT NOT NULL, subject TEXT NOT NULL, " +
        "email TEXT, name TEXT NOT NULL, created_at INTEGER NOT NULL, last_login_at INTEGER, UNIQUE (issuer, subject))",
    );
    db.exec(
      "CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, csrf TEXT NOT NULL, " +
        "created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)",
    );
    db.exec(
      "CREATE TABLE IF NOT EXISTS oauth_grants (family TEXT PRIMARY KEY, user_id TEXT NOT NULL, client_id TEXT NOT NULL, " +
        "client_name TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER)",
    );
    db.exec("CREATE INDEX IF NOT EXISTS oauth_grants_user ON oauth_grants(user_id)");
  }

  upsert(identity: Identity): User {
    const now = this.now();
    const existing = this.db
      .prepare("SELECT id FROM users WHERE issuer = ? AND subject = ?")
      .get(identity.issuer, identity.subject) as Row | undefined;
    if (existing) {
      this.db
        .prepare("UPDATE users SET email = ?, name = ?, last_login_at = ? WHERE id = ?")
        .run(identity.email, identity.name, now, String(existing.id));
      return { id: String(existing.id), email: identity.email, name: identity.name };
    }
    const id = randomUUID();
    this.db
      .prepare(
        "INSERT INTO users (id, issuer, subject, email, name, created_at, last_login_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(id, identity.issuer, identity.subject, identity.email, identity.name, now, now);
    return { id, email: identity.email, name: identity.name };
  }

  get(userId: string): User | undefined {
    const row = this.db.prepare("SELECT id, email, name FROM users WHERE id = ?").get(userId) as Row | undefined;
    return row ? { id: String(row.id), email: str(row.email), name: String(row.name) } : undefined;
  }

  /** Display names for a set of user ids (for the usage overview). */
  names(ids: string[]): Map<string, string> {
    const names = new Map<string, string>();
    for (const id of new Set(ids)) {
      const user = this.get(id);
      if (user) names.set(id, user.name);
    }
    return names;
  }

  // ---- Web sessions: opaque cookies, each with its own CSRF token for changing API requests ----

  createSession(userId: string): { token: string; session: Session } {
    const token = newSecret();
    const now = this.now();
    this.db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(now);
    const session: Session = { hash: digest(token), userId, csrf: newSecret() };
    this.db
      .prepare("INSERT INTO sessions (token_hash, user_id, csrf, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
      .run(session.hash, userId, session.csrf, now, now + SESSION_TTL_MS);
    return { token, session };
  }

  session(token: string): { session: Session; user: User } | undefined {
    if (!token) return undefined;
    const row = this.db
      .prepare("SELECT token_hash, user_id, csrf FROM sessions WHERE token_hash = ? AND expires_at > ?")
      .get(digest(token), this.now()) as Row | undefined;
    if (!row) return undefined;
    const user = this.get(String(row.user_id));
    if (!user) return undefined;
    return { session: { hash: String(row.token_hash), userId: user.id, csrf: String(row.csrf) }, user };
  }

  deleteSession(session: Session): void {
    this.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(session.hash);
  }

  // ---- OAuth grants: which user a token family acts for ----

  recordGrant(family: string, userId: string, clientId: string, clientName: string): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO oauth_grants (family, user_id, client_id, client_name, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(family, userId, clientId, clientName, this.now());
  }

  /** The user and client name a grant acts for, if the grant and the user still exist. */
  grant(family: string): { userId: string; clientName: string } | undefined {
    const row = this.db
      .prepare(
        "SELECT g.user_id, g.client_name, g.last_used_at FROM oauth_grants g JOIN users u ON u.id = g.user_id WHERE g.family = ?",
      )
      .get(family) as Row | undefined;
    if (!row) return undefined;
    const now = this.now();
    if (row.last_used_at === null || now - Number(row.last_used_at) > TOUCH_INTERVAL_MS) {
      this.db.prepare("UPDATE oauth_grants SET last_used_at = ? WHERE family = ?").run(now, family);
    }
    return { userId: String(row.user_id), clientName: String(row.client_name) };
  }

  connections(userId: string): Connection[] {
    const rows = this.db
      .prepare(
        "SELECT family, client_name, created_at, last_used_at FROM oauth_grants WHERE user_id = ? ORDER BY created_at",
      )
      .all(userId) as Row[];
    return rows.map((row) => ({
      id: String(row.family),
      clientName: String(row.client_name),
      createdAt: iso(row.created_at)!,
      lastUsedAt: iso(row.last_used_at),
    }));
  }

  /** Whether the grant belongs to the user (or exists, without a user). */
  ownsGrant(family: string, userId?: string): boolean {
    const row =
      userId === undefined
        ? this.db.prepare("SELECT 1 FROM oauth_grants WHERE family = ?").get(family)
        : this.db.prepare("SELECT 1 FROM oauth_grants WHERE family = ? AND user_id = ?").get(family, userId);
    return row !== undefined;
  }

  deleteGrant(family: string): void {
    this.db.prepare("DELETE FROM oauth_grants WHERE family = ?").run(family);
  }
}

/** __Host- binds the cookie to this exact origin (secure, path=/, no Domain); plain HTTP is only for loopback. */
export function sessionCookieName(publicUrl: string): string {
  return publicUrl.startsWith("https://") ? "__Host-openai_session" : "openai_session";
}

export function readCookie(header: string | undefined, name: string): string {
  for (const part of (header ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) {
      try {
        return decodeURIComponent(rest.join("="));
      } catch {
        return "";
      }
    }
  }
  return "";
}

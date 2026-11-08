/**
 * Persistent OAuth state in SQLite (node:sqlite). Only SHA-256 hashes of client IDs, pending requests,
 * codes and tokens are stored as keys. Every grant belongs to a family; revoking the family removes
 * every code, access token and refresh token issued for one consent.
 */
import { createHash } from "node:crypto";
import { closeSync, chmodSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export type GrantKind = "client" | "pending" | "code" | "access" | "refresh" | "login";

export interface GrantRow<T> {
  payload: T;
  family: string | null;
  used: boolean;
  expires: number;
}

export function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export class GrantStore {
  /** Shared with the user store (users, sessions, grant owners) so that revocations stay atomic. */
  readonly db: DatabaseSync;

  constructor(
    path: string,
    private readonly now: () => number = () => Date.now() / 1000,
  ) {
    if (path !== ":memory:") {
      // Create owner-only before SQLite opens it; an existing file keeps its data but is tightened.
      closeSync(openSync(path, "a", 0o600));
      chmodSync(path, 0o600);
    }
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = DELETE; PRAGMA busy_timeout = 5000;");
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS grants (kind TEXT NOT NULL, key TEXT NOT NULL, payload TEXT NOT NULL, " +
        "expires REAL NOT NULL, family TEXT, used INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (kind, key))",
    );
    this.db.exec("CREATE INDEX IF NOT EXISTS grants_family ON grants(family)");
  }

  put(kind: GrantKind, secret: string, payload: unknown, ttlSeconds: number, family: string | null = null): void {
    const now = this.now();
    this.db.prepare("DELETE FROM grants WHERE expires < ?").run(now);
    this.db
      .prepare("INSERT INTO grants (kind, key, payload, expires, family) VALUES (?, ?, ?, ?, ?)")
      .run(kind, digest(secret), JSON.stringify(payload), now + ttlSeconds, family);
  }

  /** A live (unexpired) row, used or not. */
  get<T>(kind: GrantKind, secret: string): GrantRow<T> | undefined {
    const row = this.db
      .prepare("SELECT payload, family, used, expires FROM grants WHERE kind = ? AND key = ? AND expires > ?")
      .get(kind, digest(secret), this.now()) as
      { payload: string; family: string | null; used: number; expires: number } | undefined;
    if (!row) return undefined;
    return { payload: JSON.parse(row.payload) as T, family: row.family, used: row.used !== 0, expires: row.expires };
  }

  markUsed(kind: GrantKind, secret: string): void {
    this.db.prepare("UPDATE grants SET used = 1 WHERE kind = ? AND key = ?").run(kind, digest(secret));
  }

  /** Consumes a single-use row (login state): returns its payload once, then it is gone. */
  take<T>(kind: GrantKind, secret: string): T | undefined {
    const row = this.get<T>(kind, secret);
    if (!row) return undefined;
    this.delete(kind, secret);
    return row.payload;
  }

  delete(kind: GrantKind, secret: string): void {
    this.db.prepare("DELETE FROM grants WHERE kind = ? AND key = ?").run(kind, digest(secret));
  }

  revokeFamily(family: string): void {
    this.db.prepare("DELETE FROM grants WHERE family = ?").run(family);
  }

  count(kind: GrantKind): number {
    const row = this.db
      .prepare("SELECT count(*) AS n FROM grants WHERE kind = ? AND expires > ?")
      .get(kind, this.now()) as { n: number };
    return Number(row.n);
  }

  /** Runs fn atomically. node:sqlite is synchronous, so fn must not await. */
  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }
}

/**
 * The media library: generated and input images and generated speech, stored as files in /data/media with
 * metadata in SQLite. Files are served only through signed, expiring links (HMAC with a key kept in /data).
 */
import { createHmac, randomBytes } from "node:crypto";
import { closeSync, chmodSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { safeEqual } from "./oauth/provider.js";

export type MediaKind = "image" | "audio";
export type MediaSource = "generated" | "edited" | "input" | "speech";

export interface MediaRecord {
  id: string;
  kind: MediaKind;
  mime: string;
  bytes: number;
  source: MediaSource;
  model: string | null;
  prompt: string | null;
  params: Record<string, unknown>;
  parents: string[];
  usd: number | null;
  created: number;
  expires: number | null;
}

interface Row {
  id: string;
  kind: string;
  mime: string;
  bytes: number;
  source: string;
  model: string | null;
  prompt: string | null;
  params: string;
  parents: string;
  usd: number | null;
  created: number;
  expires: number | null;
}

export const EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "audio/mpeg": "mp3",
  "audio/ogg": "opus",
  "audio/aac": "aac",
  "audio/flac": "flac",
  "audio/wav": "wav",
  "audio/L16": "pcm",
  "audio/mp4": "m4a",
  "audio/webm": "webm",
  "video/mp4": "mp4",
};

/** Image type from magic bytes; only the formats the OpenAI image endpoints accept. */
export function sniffImage(data: Buffer): string | undefined {
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "image/png";
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (data.length >= 12 && data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP") {
    return "image/webp";
  }
  return undefined;
}

/** Audio or video type from magic bytes; only containers the OpenAI transcription endpoint accepts. */
export function sniffAudio(data: Buffer): string | undefined {
  const ascii = (start: number, end: number) => (data.length >= end ? data.toString("latin1", start, end) : "");
  if (ascii(0, 3) === "ID3" || (data.length >= 2 && data[0] === 0xff && (data[1]! & 0xe0) === 0xe0)) {
    return "audio/mpeg";
  }
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE") return "audio/wav";
  if (ascii(0, 4) === "OggS") return "audio/ogg";
  if (ascii(0, 4) === "fLaC") return "audio/flac";
  if (data.length >= 4 && data.readUInt32BE(0) === 0x1a45dfa3) return "audio/webm";
  if (ascii(4, 8) === "ftyp") return /^(M4A |M4B |M4P )$/.test(ascii(8, 12)) ? "audio/mp4" : "video/mp4";
  return undefined;
}

const ID_PATTERN = /^(img|aud)_[A-Za-z0-9_-]{16}$/;
const UPLOAD_PATTERN = /^upl_[A-Za-z0-9_-]{16}$/;

export function isMediaId(value: string): boolean {
  return ID_PATTERN.test(value);
}

function fromRow(row: Row): MediaRecord {
  return {
    id: row.id,
    kind: row.kind as MediaKind,
    mime: row.mime,
    bytes: Number(row.bytes),
    source: row.source as MediaSource,
    model: row.model,
    prompt: row.prompt,
    params: JSON.parse(row.params) as Record<string, unknown>,
    parents: JSON.parse(row.parents) as string[],
    usd: row.usd,
    created: Number(row.created),
    expires: row.expires === null ? null : Number(row.expires),
  };
}

export interface LibraryOptions {
  db: DatabaseSync;
  dir: string;
  /** Link signing key file, created on first start. */
  keyPath: string;
  publicUrl: string;
  retentionDays: number;
  linkTtlSeconds: number;
  now?: () => number;
}

export interface AddOptions {
  kind: MediaKind;
  mime: string;
  data: Buffer;
  source: MediaSource;
  model?: string;
  prompt?: string;
  params?: Record<string, unknown>;
  parents?: string[];
  usd?: number;
}

export class Library {
  private readonly db: DatabaseSync;
  private readonly dir: string;
  private readonly publicUrl: string;
  private readonly retentionSeconds: number;
  readonly linkTtlSeconds: number;
  private readonly now: () => number;
  private readonly key: Buffer;

  constructor(options: LibraryOptions) {
    this.db = options.db;
    this.dir = options.dir;
    this.publicUrl = options.publicUrl.replace(/\/+$/, "");
    this.retentionSeconds = options.retentionDays * 86400;
    this.linkTtlSeconds = options.linkTtlSeconds;
    this.now = options.now ?? (() => Date.now() / 1000);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.key = this.loadKey(options.keyPath);
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS media (id TEXT PRIMARY KEY, kind TEXT NOT NULL, mime TEXT NOT NULL, " +
        "bytes INTEGER NOT NULL, source TEXT NOT NULL, model TEXT, prompt TEXT, params TEXT NOT NULL, " +
        "parents TEXT NOT NULL, usd REAL, created REAL NOT NULL, expires REAL)",
    );
    this.db.exec("CREATE INDEX IF NOT EXISTS media_created ON media(created)");
    this.db.exec("CREATE TABLE IF NOT EXISTS uploads (id TEXT PRIMARY KEY, expires REAL NOT NULL)");
  }

  /** The link signing key, created owner-only on first start. Deleting it invalidates every link. */
  private loadKey(path: string): Buffer {
    if (!existsSync(path)) {
      closeSync(openSync(path, "a", 0o600));
      writeFileSync(path, randomBytes(32).toString("base64url"));
    }
    chmodSync(path, 0o600);
    const key = readFileSync(path, "utf8").trim();
    if (key.length < 32) throw new Error(`${path} is not a valid link signing key`);
    return Buffer.from(key);
  }

  private file(record: Pick<MediaRecord, "id" | "mime">): string {
    return join(this.dir, `${record.id}.${EXTENSIONS[record.mime] ?? "bin"}`);
  }

  add(options: AddOptions): MediaRecord {
    const prefix = options.kind === "image" ? "img" : "aud";
    const id = `${prefix}_${randomBytes(12).toString("base64url")}`;
    const created = this.now();
    const record: MediaRecord = {
      id,
      kind: options.kind,
      mime: options.mime,
      bytes: options.data.length,
      source: options.source,
      model: options.model ?? null,
      prompt: options.prompt ?? null,
      params: options.params ?? {},
      parents: options.parents ?? [],
      usd: options.usd ?? null,
      created,
      expires: this.retentionSeconds > 0 ? created + this.retentionSeconds : null,
    };
    writeFileSync(this.file(record), options.data, { mode: 0o600 });
    this.db
      .prepare(
        "INSERT INTO media (id, kind, mime, bytes, source, model, prompt, params, parents, usd, created, expires) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        record.id,
        record.kind,
        record.mime,
        record.bytes,
        record.source,
        record.model,
        record.prompt,
        JSON.stringify(record.params),
        JSON.stringify(record.parents),
        record.usd,
        record.created,
        record.expires,
      );
    return record;
  }

  get(id: string): MediaRecord | undefined {
    if (!isMediaId(id)) return undefined;
    const row = this.db
      .prepare("SELECT * FROM media WHERE id = ? AND (expires IS NULL OR expires > ?)")
      .get(id, this.now()) as Row | undefined;
    return row ? fromRow(row) : undefined;
  }

  read(record: MediaRecord): Buffer {
    return readFileSync(this.file(record));
  }

  /** Newest first; `before` is the id of the last item of the previous page. */
  list(options: { kind?: MediaKind; limit: number; before?: string; query?: string }): MediaRecord[] {
    const clauses = ["(expires IS NULL OR expires > ?)"];
    const params: (string | number)[] = [this.now()];
    if (options.kind) {
      clauses.push("kind = ?");
      params.push(options.kind);
    }
    if (options.before) {
      const cursor = this.get(options.before);
      if (cursor) {
        clauses.push("(created < ? OR (created = ? AND id < ?))");
        params.push(cursor.created, cursor.created, cursor.id);
      }
    }
    if (options.query) {
      clauses.push("prompt LIKE ? ESCAPE '\\'");
      params.push(`%${options.query.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    }
    params.push(options.limit);
    const rows = this.db
      .prepare(`SELECT * FROM media WHERE ${clauses.join(" AND ")} ORDER BY created DESC, id DESC LIMIT ?`)
      .all(...params) as unknown as Row[];
    return rows.map(fromRow);
  }

  delete(id: string): boolean {
    const record = this.get(id);
    if (!record) return false;
    this.db.prepare("DELETE FROM media WHERE id = ?").run(id);
    rmSync(this.file(record), { force: true });
    return true;
  }

  /** Removes expired items and their files, and expired upload tickets; returns how many items were removed. */
  purge(): number {
    this.db.prepare("DELETE FROM uploads WHERE expires <= ?").run(this.now());
    const rows = this.db
      .prepare("SELECT id, mime FROM media WHERE expires IS NOT NULL AND expires <= ?")
      .all(this.now()) as unknown as Pick<MediaRecord, "id" | "mime">[];
    for (const row of rows) {
      this.db.prepare("DELETE FROM media WHERE id = ?").run(row.id);
      rmSync(this.file(row), { force: true });
    }
    return rows.length;
  }

  private signature(id: string, expires: number, purpose = "media"): string {
    // Media links keep their original message format so that links issued before uploads existed stay valid.
    const message = purpose === "media" ? `${id}.${expires}` : `${purpose}.${id}.${expires}`;
    return createHmac("sha256", this.key).update(message).digest("base64url");
  }

  /**
   * A signed, single-use upload URL valid for ttlSeconds. The client sends the file there directly (PUT or POST,
   * raw body), so the file never has to pass through the assistant as base64.
   */
  uploadTicket(ttlSeconds: number): { id: string; url: string; expires: number } {
    const id = `upl_${randomBytes(12).toString("base64url")}`;
    const expires = Math.floor(this.now() + ttlSeconds);
    this.db.prepare("INSERT INTO uploads (id, expires) VALUES (?, ?)").run(id, expires);
    const url = `${this.publicUrl}/upload/${id}?exp=${expires}&sig=${this.signature(id, expires, "upload")}`;
    return { id, url, expires };
  }

  /** Whether an upload URL is signed, unexpired and not used yet. Does not use it up. */
  verifyUpload(id: string, exp: string, sig: string): boolean {
    if (!UPLOAD_PATTERN.test(id) || !/^\d{1,12}$/.test(exp)) return false;
    const expires = Number(exp);
    if (expires <= this.now()) return false;
    if (!safeEqual(sig, this.signature(id, expires, "upload"))) return false;
    return this.db.prepare("SELECT 1 FROM uploads WHERE id = ? AND expires > ?").get(id, this.now()) !== undefined;
  }

  /** Uses up an upload ticket; false when it was already used or has expired. */
  consumeUpload(id: string): boolean {
    return (
      Number(this.db.prepare("DELETE FROM uploads WHERE id = ? AND expires > ?").run(id, this.now()).changes) === 1
    );
  }

  /** A signed download link valid for linkTtlSeconds (never beyond the item's own expiry). */
  link(record: MediaRecord): { url: string; expires: number } {
    let expires = Math.floor(this.now() + this.linkTtlSeconds);
    if (record.expires !== null) expires = Math.min(expires, Math.floor(record.expires));
    const ext = EXTENSIONS[record.mime] ?? "bin";
    const url = `${this.publicUrl}/media/${record.id}.${ext}?exp=${expires}&sig=${this.signature(record.id, expires)}`;
    return { url, expires };
  }

  /** The record for a signed link, or undefined when the signature is wrong or the link expired. */
  verifyLink(id: string, exp: string, sig: string): MediaRecord | undefined {
    if (!isMediaId(id) || !/^\d{1,12}$/.test(exp)) return undefined;
    const expires = Number(exp);
    if (expires <= this.now()) return undefined;
    if (!safeEqual(sig, this.signature(id, expires))) return undefined;
    return this.get(id);
  }

  /** Resolves one of our own signed links (as pasted back by the assistant) to its id. */
  idFromOwnLink(raw: string): string | undefined {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return undefined;
    }
    if (url.origin !== this.publicUrl) return undefined;
    const match = /^\/media\/((?:img|aud)_[A-Za-z0-9_-]{16})(?:\.[a-z0-9]+)?$/.exec(url.pathname);
    return match?.[1];
  }
}

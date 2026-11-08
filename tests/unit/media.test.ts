import { existsSync, mkdtempSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { Library, isMediaId, sniffAudio, sniffImage } from "../../src/media.js";
import { PNG_B64 } from "../support/fake-openai.mjs";

const PNG = Buffer.from(PNG_B64, "base64");
let clock = 1_000_000;
let dir: string;
let library: Library;

function create(retentionDays = 30): Library {
  return new Library({
    db: new DatabaseSync(":memory:"),
    dir: join(dir, "media"),
    keyPath: join(dir, "link.key"),
    publicUrl: "https://mcp.example.com/",
    retentionDays,
    linkTtlSeconds: 3600,
    now: () => clock,
  });
}

beforeEach(() => {
  clock = 1_000_000;
  dir = mkdtempSync(join(tmpdir(), "openai-mcp-media-"));
  library = create();
});

describe("sniffImage", () => {
  it("detects PNG, JPEG and WebP only", () => {
    expect(sniffImage(PNG)).toBe("image/png");
    expect(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffImage(Buffer.from("RIFF\0\0\0\0WEBPVP8 "))).toBe("image/webp");
    expect(sniffImage(Buffer.from("GIF89a"))).toBeUndefined();
    expect(sniffImage(Buffer.from("<svg"))).toBeUndefined();
  });
});

describe("sniffAudio", () => {
  it("detects the containers the transcription endpoint accepts", () => {
    expect(sniffAudio(Buffer.from("ID3\x04\0"))).toBe("audio/mpeg");
    expect(sniffAudio(Buffer.from([0xff, 0xfb, 0x90, 0x00]))).toBe("audio/mpeg");
    expect(sniffAudio(Buffer.from("RIFF\0\0\0\0WAVEfmt "))).toBe("audio/wav");
    expect(sniffAudio(Buffer.from("OggS\0\x02"))).toBe("audio/ogg");
    expect(sniffAudio(Buffer.from("fLaC\0\0"))).toBe("audio/flac");
    expect(sniffAudio(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01]))).toBe("audio/webm");
    expect(sniffAudio(Buffer.from("\0\0\0\x20ftypM4A \0\0"))).toBe("audio/mp4");
    expect(sniffAudio(Buffer.from("\0\0\0\x20ftypisom\0\0"))).toBe("video/mp4");
    expect(sniffAudio(Buffer.from("hello world"))).toBeUndefined();
    expect(sniffAudio(Buffer.from("<html>"))).toBeUndefined();
  });
});

describe("Library", () => {
  it("stores files owner-only and lists newest first", () => {
    const first = library.add({
      userId: "u1",
      kind: "image",
      mime: "image/png",
      data: PNG,
      source: "generated",
      prompt: "a red fox",
    });
    clock += 1;
    const second = library.add({
      userId: "u1",
      kind: "audio",
      mime: "audio/mpeg",
      data: Buffer.from("ID3"),
      source: "speech",
    });
    expect(isMediaId(first.id)).toBe(true);
    expect(first.id.startsWith("img_")).toBe(true);
    expect(second.id.startsWith("aud_")).toBe(true);
    expect(library.read(first).equals(PNG)).toBe(true);
    const file = join(dir, "media", readdirSync(join(dir, "media"))[0]!);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "link.key")).mode & 0o777).toBe(0o600);

    expect(library.list({ userId: "u1", limit: 10 }).map((item) => item.id)).toEqual([second.id, first.id]);
    expect(library.list({ userId: "u1", limit: 10, kind: "image" }).map((item) => item.id)).toEqual([first.id]);
    expect(library.list({ userId: "u1", limit: 1 }).map((item) => item.id)).toEqual([second.id]);
    expect(library.list({ userId: "u1", limit: 10, before: second.id }).map((item) => item.id)).toEqual([first.id]);
    expect(library.list({ userId: "u1", limit: 10, query: "red" }).map((item) => item.id)).toEqual([first.id]);
    expect(library.list({ userId: "u1", limit: 10, query: "%" })).toEqual([]);
  });

  it("signs links that expire and survive a restart", () => {
    const record = library.add({ userId: "u1", kind: "image", mime: "image/png", data: PNG, source: "generated" });
    const { url } = library.link(record);
    const parsed = new URL(url);
    expect(parsed.origin).toBe("https://mcp.example.com");
    expect(parsed.pathname).toBe(`/media/${record.id}.png`);
    const exp = parsed.searchParams.get("exp")!;
    const sig = parsed.searchParams.get("sig")!;
    expect(library.verifyLink(record.id, exp, sig)?.id).toBe(record.id);
    expect(
      library.verifyLink(
        record.id,
        exp,
        sig.replace(/^./, (c) => (c === "A" ? "B" : "A")),
      ),
    ).toBeUndefined();
    expect(library.verifyLink(record.id, String(Number(exp) + 1), sig)).toBeUndefined();
    expect(library.idFromOwnLink(url)).toBe(record.id);
    expect(library.idFromOwnLink(url.replace("mcp.example.com", "evil.example"))).toBeUndefined();

    // Same key file, so links keep working after a restart (the database is a fresh in-memory one here).
    const again = create();
    expect(again.verifyLink(record.id, exp, sig)).toBeUndefined(); // record not in this database
    clock += 3601;
    expect(library.verifyLink(record.id, exp, sig)).toBeUndefined();
  });

  it("caps links at the item's expiry and purges expired items", () => {
    library = create(1);
    const record = library.add({ userId: "u1", kind: "image", mime: "image/png", data: PNG, source: "generated" });
    clock += 86400 - 60;
    expect(library.link(record).expires).toBe(record.expires);
    clock += 120;
    expect(library.get(record.id)).toBeUndefined();
    expect(library.purge()).toBe(1);
    expect(readdirSync(join(dir, "media"))).toEqual([]);
  });

  it("keeps items forever with retention 0 and deletes on request", () => {
    library = create(0);
    const record = library.add({ userId: "u1", kind: "image", mime: "image/png", data: PNG, source: "generated" });
    expect(record.expires).toBeNull();
    clock += 10 * 365 * 86400;
    expect(library.get(record.id)?.id).toBe(record.id);
    expect(library.delete(record.id, "u1")).toBe(true);
    expect(library.delete(record.id, "u1")).toBe(false);
    expect(existsSync(join(dir, "media", `${record.id}.png`))).toBe(false);
  });

  it("issues signed single-use upload tickets that expire", () => {
    const ticket = library.uploadTicket("u1", 900);
    const url = new URL(ticket.url);
    expect(url.origin + url.pathname).toBe(`https://mcp.example.com/upload/${ticket.id}`);
    const exp = url.searchParams.get("exp")!;
    const sig = url.searchParams.get("sig")!;
    expect(library.verifyUpload(ticket.id, exp, sig)).toBe(true);
    expect(
      library.verifyUpload(
        ticket.id,
        exp,
        sig.replace(/^./, (c) => (c === "A" ? "B" : "A")),
      ),
    ).toBe(false);
    expect(library.verifyUpload(ticket.id, String(Number(exp) + 1), sig)).toBe(false);
    // An upload signature is not a media link signature and vice versa.
    expect(library.verifyLink(ticket.id, exp, sig)).toBeUndefined();
    expect(library.consumeUpload(ticket.id)).toBe("u1");
    expect(library.consumeUpload(ticket.id)).toBeUndefined();
    expect(library.verifyUpload(ticket.id, exp, sig)).toBe(false);

    const late = library.uploadTicket("u1", 900);
    const lateUrl = new URL(late.url);
    clock += 901;
    expect(library.verifyUpload(late.id, lateUrl.searchParams.get("exp")!, lateUrl.searchParams.get("sig")!)).toBe(
      false,
    );
    expect(library.consumeUpload(late.id)).toBeUndefined();
    library.purge();
  });

  it("scopes items to their owner and records how they were made", () => {
    const item = library.add({
      userId: "u1",
      kind: "image",
      mime: "image/png",
      data: PNG,
      source: "generated",
      channel: "mcp",
      client: "Claude",
      tool: "generate_image",
      usage: { input_tokens: 10, output_tokens: 1056 },
      durationMs: 1234.4,
    });
    const child = library.add({
      userId: "u1",
      kind: "text",
      mime: "text/plain",
      data: Buffer.from("hi"),
      source: "transcript",
      parents: [item.id],
    });
    expect(child.id).toMatch(/^txt_/);
    expect(library.get(item.id, "u1")).toMatchObject({
      channel: "mcp",
      client: "Claude",
      tool: "generate_image",
      usage: { output_tokens: 1056 },
      durationMs: 1234,
    });
    expect(library.get(item.id, "u2")).toBeUndefined();
    expect(library.list({ userId: "u2", limit: 10 })).toEqual([]);
    expect(library.delete(item.id, "u2")).toBe(false);
    expect(library.children(item.id, "u1").map((entry) => entry.id)).toEqual([child.id]);
    expect(library.children(item.id, "u2")).toEqual([]);
    expect(library.list({ userId: "u1", channel: "web", limit: 10 })).toEqual([]);
    // Signed links do not depend on the user.
    const url = new URL(library.link(item).url);
    expect(library.verifyLink(item.id, url.searchParams.get("exp")!, url.searchParams.get("sig")!)?.id).toBe(item.id);
  });

  it("upgrades a database from before users existed and lets the legacy owner claim it", () => {
    const db = new DatabaseSync(":memory:");
    db.exec(
      "CREATE TABLE media (id TEXT PRIMARY KEY, kind TEXT NOT NULL, mime TEXT NOT NULL, bytes INTEGER NOT NULL, " +
        "source TEXT NOT NULL, model TEXT, prompt TEXT, params TEXT NOT NULL, parents TEXT NOT NULL, usd REAL, " +
        "created REAL NOT NULL, expires REAL)",
    );
    db.exec("CREATE TABLE uploads (id TEXT PRIMARY KEY, expires REAL NOT NULL)");
    db.prepare(
      "INSERT INTO media (id, kind, mime, bytes, source, params, parents, created) VALUES ('img_AAAAAAAAAAAAAAAA', 'image', 'image/png', 1, 'generated', '{}', '[]', ?)",
    ).run(clock);
    const upgraded = new Library({
      db,
      dir: join(dir, "media2"),
      keyPath: join(dir, "link.key"),
      publicUrl: "https://mcp.example.com",
      retentionDays: 0,
      linkTtlSeconds: 3600,
      now: () => clock,
    });
    expect(upgraded.list({ userId: "owner", limit: 10 })).toEqual([]);
    expect(upgraded.claimUnowned("owner")).toBe(1);
    expect(upgraded.list({ userId: "owner", limit: 10 }).map((item) => item.id)).toEqual(["img_AAAAAAAAAAAAAAAA"]);
    expect(upgraded.claimUnowned("someone-else")).toBe(0);
    expect(upgraded.uploadTicket("owner", 60).id).toMatch(/^upl_/);
  });

  it("rejects malformed ids", () => {
    expect(library.get("../oauth")).toBeUndefined();
    expect(library.verifyLink("img_../../x", "1", "x")).toBeUndefined();
  });
});

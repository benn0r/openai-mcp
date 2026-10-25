/**
 * Downloads an input file (image to edit, audio to transcribe) from a public URL. The server sits inside a
 * private network, so every connection is checked at DNS resolution time: loopback, private, link-local,
 * CGNAT, multicast and other non-public addresses are refused, including after redirects (no rebinding window,
 * because the checked address is the one connected to).
 */
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";

const BLOCKED = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  BLOCKED.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["64:ff9b::", 96],
  ["100::", 64],
  ["2001:db8::", 32],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  BLOCKED.addSubnet(network, prefix, "ipv6");
}

export function addressBlocked(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return true;
  if (family === 6) {
    // IPv4-mapped and -compatible forms are checked as the IPv4 address they carry (BlockList itself matches
    // IPv4 addresses against IPv6 rules, so ::ffff:0:0/96 must not be a rule).
    const mapped = /^::(?:ffff:)?(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (mapped) return BLOCKED.check(mapped[1]!, "ipv4");
    return BLOCKED.check(address, "ipv6");
  }
  return BLOCKED.check(address, "ipv4");
}

export class FetchError extends Error {}

/** A DNS lookup that fails when any resolved address is non-public. */
export const publicLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (error, addresses: LookupAddress[]) => {
    if (error) return callback(error, "", 0);
    const blocked = addresses.find((entry) => addressBlocked(entry.address));
    if (blocked || addresses.length === 0) {
      return callback(new FetchError(`${hostname} resolves to a non-public address`), "", 0);
    }
    if (options.all) return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, addresses);
    return callback(null, addresses[0]!.address, addresses[0]!.family);
  });
};

export interface Downloaded {
  data: Buffer;
  contentType: string;
  filename: string;
}

export interface FetchOptions {
  maxBytes: number;
  timeoutMs?: number;
  maxRedirects?: number;
  /** Tests only: allows loopback targets. */
  lookup?: LookupFunction;
}

function filenameOf(url: URL): string {
  const last = decodeURIComponent(url.pathname.split("/").pop() ?? "");
  return /^[\w.-]{1,128}$/.test(last) ? last : "input";
}

export function checkUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new FetchError("Not a valid URL.");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new FetchError("Only http(s) URLs are supported.");
  if (url.username || url.password) throw new FetchError("URLs with credentials are not supported.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && addressBlocked(host)) throw new FetchError("The URL points to a non-public address.");
  return url;
}

export async function fetchPublic(raw: string, options: FetchOptions): Promise<Downloaded> {
  let url = checkUrl(raw);
  const redirects = options.maxRedirects ?? 3;
  for (let hop = 0; ; hop++) {
    const response = await get(url, options);
    const status = response.statusCode ?? 0;
    if (status >= 300 && status < 400 && response.headers.location) {
      response.resume();
      if (hop >= redirects) throw new FetchError("Too many redirects.");
      url = checkUrl(new URL(response.headers.location, url).href);
      continue;
    }
    if (status !== 200) {
      response.resume();
      throw new FetchError(`The URL answered HTTP ${status}.`);
    }
    const declared = Number(response.headers["content-length"] ?? 0);
    if (declared > options.maxBytes) {
      response.destroy();
      throw new FetchError(`The file is larger than ${options.maxBytes} bytes.`);
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      size += (chunk as Buffer).length;
      if (size > options.maxBytes) {
        response.destroy();
        throw new FetchError(`The file is larger than ${options.maxBytes} bytes.`);
      }
      chunks.push(chunk as Buffer);
    }
    const contentType = String(response.headers["content-type"] ?? "application/octet-stream")
      .split(";")[0]!
      .trim()
      .toLowerCase();
    return { data: Buffer.concat(chunks), contentType, filename: filenameOf(url) };
  }
}

function get(url: URL, options: FetchOptions): Promise<IncomingMessage> {
  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = send(
      url,
      {
        method: "GET",
        lookup: options.lookup ?? publicLookup,
        timeout: options.timeoutMs ?? 30_000,
        headers: { "User-Agent": "openai-mcp/0.1", Accept: "*/*" },
      },
      resolve,
    );
    req.on("timeout", () => req.destroy(new FetchError("The download timed out.")));
    req.on("error", (error) => reject(error instanceof FetchError ? error : new FetchError(error.message)));
    req.end();
  });
}

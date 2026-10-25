import { createServer, type Server } from "node:http";
import type { AddressInfo, LookupFunction } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FetchError, addressBlocked, checkUrl, fetchPublic } from "../../src/fetchurl.js";

describe("addressBlocked", () => {
  it("blocks non-public IPv4 addresses", () => {
    for (const address of [
      "127.0.0.1",
      "10.1.2.3",
      "172.20.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
    ]) {
      expect(addressBlocked(address), address).toBe(true);
    }
    expect(addressBlocked("93.184.216.34")).toBe(false);
  });
  it("blocks non-public and mapped IPv6 addresses", () => {
    for (const address of ["::1", "::", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1"]) {
      expect(addressBlocked(address), address).toBe(true);
    }
    expect(addressBlocked("2606:4700::1111")).toBe(false);
    expect(addressBlocked("::ffff:93.184.216.34")).toBe(false);
  });
  it("blocks anything that is not an IP", () => {
    expect(addressBlocked("localhost")).toBe(true);
  });
});

describe("checkUrl", () => {
  it("accepts public http(s) URLs only", () => {
    expect(checkUrl("https://example.com/a.png").hostname).toBe("example.com");
    expect(() => checkUrl("file:///etc/passwd")).toThrow(FetchError);
    expect(() => checkUrl("ftp://example.com/a")).toThrow(FetchError);
    expect(() => checkUrl("https://user:pw@example.com/")).toThrow(FetchError);
    expect(() => checkUrl("http://127.0.0.1:8080/health")).toThrow(/non-public/);
    expect(() => checkUrl("http://[::1]/")).toThrow(/non-public/);
    expect(() => checkUrl("not a url")).toThrow(FetchError);
  });
});

describe("fetchPublic", () => {
  let server: Server;
  let port = 0;
  // Pretends that test.example resolves to the loopback test server, so the real checks can be bypassed in tests.
  const testLookup: LookupFunction = (_host, options, callback) => {
    if (options.all)
      return (callback as never as (e: null, a: unknown[]) => void)(null, [{ address: "127.0.0.1", family: 4 }]);
    callback(null, "127.0.0.1", 4);
  };

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === "/file.mp3") return res.writeHead(200, { "Content-Type": "audio/mpeg; x=1" }).end("ID3data");
      if (req.url === "/big") return res.writeHead(200).end(Buffer.alloc(2048));
      if (req.url === "/to-private") return res.writeHead(302, { Location: "http://10.0.0.1/secret" }).end();
      if (req.url === "/loop") return res.writeHead(302, { Location: "/loop" }).end();
      if (req.url === "/to-file") return res.writeHead(302, { Location: "/file.mp3" }).end();
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => {
    server.close();
  });

  it("refuses hosts that resolve to loopback with the default lookup", async () => {
    await expect(fetchPublic(`http://localhost:${port}/file.mp3`, { maxBytes: 1000 })).rejects.toThrow(/non-public/);
  });

  it("downloads with type and filename and follows safe redirects", async () => {
    const file = await fetchPublic(`http://test.example:${port}/to-file`, { maxBytes: 1000, lookup: testLookup });
    expect(file.data.toString()).toBe("ID3data");
    expect(file.contentType).toBe("audio/mpeg");
    expect(file.filename).toBe("file.mp3");
  });

  it("refuses redirects to private addresses, redirect loops, errors and oversized files", async () => {
    const options = { maxBytes: 1000, lookup: testLookup };
    await expect(fetchPublic(`http://test.example:${port}/to-private`, options)).rejects.toThrow(/non-public/);
    await expect(fetchPublic(`http://test.example:${port}/loop`, options)).rejects.toThrow(/redirects/);
    await expect(fetchPublic(`http://test.example:${port}/missing`, options)).rejects.toThrow(/404/);
    await expect(fetchPublic(`http://test.example:${port}/big`, options)).rejects.toThrow(/larger/);
  });
});

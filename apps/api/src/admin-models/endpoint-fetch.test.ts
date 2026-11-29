import { createServer } from "node:http";
import { type AddressInfo, createServer as createRawServer } from "node:net";
import { describe, expect, it } from "vitest";
import { endpointFetch, endpointRequest } from "./endpoint-fetch.js";

describe("endpointFetch", () => {
  it.each([
    "http://169.254.169.254/latest/meta-data",
    "http://[::ffff:169.254.169.254]/v1",
    "http://[fd00:ec2::254]/v1",
    "http://100.100.100.200/v1",
    "http://[64:ff9b::a9fe:a9fe]/v1",
    "http://[64:ff9b::6464:64c8]/v1",
    "http://[fd20:ce::254]/v1",
    "http://admin:pass@127.0.0.1/v1",
    "file:///etc/passwd",
  ])("refuses %s", async (url) => {
    await expect(endpointFetch(url)).rejects.toThrow(/not allowed|only http/);
  });

  it("reaches a private address but follows no redirect", async () => {
    const server = createServer((req, res) => {
      if (req.url === "/away") res.writeHead(307, { location: "/ok" }).end();
      else res.end("ok");
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      expect(await (await endpointFetch(`${base}/ok`)).text()).toBe("ok");
      await expect(endpointFetch(`${base}/away`)).rejects.toThrow("redirect");
      // The name is judged on the address it connects to.
      const named = base.replace("127.0.0.1", "localhost");
      expect(await (await endpointFetch(`${named}/ok`)).text()).toBe("ok");
      await expect((await endpointRequest(1)(`${base}/ok`)).text()).rejects.toThrow();
    } finally {
      server.close();
    }
  });

  it.each([
    ["an impossible status", "HTTP/1.1 999 No\r\ncontent-length: 0\r\n\r\n"],
    ["a cut off empty answer", "HTTP/1.1 205 Reset\r\ncontent-length: 10\r\n\r\nab"],
    ["an upgrade", "HTTP/1.1 101 S\r\nconnection: upgrade\r\nupgrade: x\r\n\r\n"],
    ["compression", "HTTP/1.1 200 OK\r\ncontent-encoding: gzip\r\ncontent-length: 1\r\n\r\nx"],
  ])("survives %s", async (name, reply) => {
    const server = createRawServer((socket) => {
      socket.once("data", () => socket.end(reply));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    try {
      const answered = endpointFetch(url, { method: "POST", body: "{}" });
      // A 205 has no body to cut off, so it alone answers.
      if (name === "a cut off empty answer") expect((await answered).status).toBe(205);
      else await expect(answered).rejects.toThrow();
      // Long enough for a late socket error to surface.
      await new Promise((done) => setTimeout(done, 50));
    } finally {
      server.close();
    }
  });
});

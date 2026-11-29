import { lookup as dnsLookup } from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { Readable, Transform } from "node:stream";

// A workspace's model endpoint is meant to be on a private network, so private addresses are
// allowed here. Cloud metadata and other link-local addresses never are, redirects are refused
// so a prompt and its key go only where the administrator pointed them, and a response is
// capped because the endpoint shares this process with every other workspace.

const MAX_BYTES = 16 * 1024 * 1024;

const refused = new BlockList();
refused.addSubnet("169.254.0.0", 16, "ipv4");
refused.addAddress("100.100.100.200", "ipv4");
refused.addSubnet("fe80::", 10, "ipv6");
for (const metadata of ["fd00:ec2::254", "fd00:ec2::23", "fd20:ce::254", "64:ff9b::6464:64c8"]) {
  refused.addAddress(metadata, "ipv6");
}
// IPv4 carried over NAT64.
refused.addSubnet("64:ff9b::a9fe:0", 112, "ipv6");

const isRefused = (address: string) =>
  refused.check(address, isIP(address) === 6 ? "ipv6" : "ipv4");

const notAllowed = () => new Error("endpoint address is not allowed");

// Judged on the address being connected to, so a name can't answer differently the second time.
const checkedLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    const [first] = addresses ?? [];
    if (err || !first) return callback(err ?? notAllowed(), "");
    if (addresses.some((a) => isRefused(a.address))) return callback(notAllowed(), "");
    if (options.all) return callback(null, addresses);
    callback(null, first.address, first.family);
  });
};

function capped(limit: number): Transform {
  let size = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length;
      if (size > limit) done(new Error("endpoint response is too large"));
      else done(null, chunk);
    },
  });
}

function responseFrom(res: http.IncomingMessage, maxBytes: number): Response {
  const status = res.statusCode ?? 0;
  if (status >= 300 && status < 400) throw new Error("the endpoint tried to redirect");
  if (status < 200 || status > 599) throw new Error("the endpoint gave no usable status");
  const encoding = res.headers["content-encoding"];
  if (encoding && encoding !== "identity") throw new Error("the endpoint compressed its answer");
  const headers = new Headers();
  for (let i = 0; i < res.rawHeaders.length; i += 2) {
    headers.append(res.rawHeaders[i] ?? "", res.rawHeaders[i + 1] ?? "");
  }
  if (status === 204 || status === 205) {
    res.destroy();
    return new Response(null, { status, headers });
  }
  const limited = capped(maxBytes);
  res.on("error", (err) => limited.destroy(err));
  limited.on("close", () => res.destroy());
  const stream = Readable.toWeb(res.pipe(limited)) as ReadableStream;
  return new Response(stream, { status, headers });
}

/** Enough of `fetch` for a model client: a string body, a streamed response, no redirects. */
export function endpointRequest(maxBytes = MAX_BYTES): typeof fetch {
  return async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error("only http and https endpoints are allowed");
    }
    if (url.username || url.password) throw notAllowed();
    // A literal address skips the lookup, so it is judged here.
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (isIP(host) && isRefused(host)) throw notAllowed();
    const body = init.body ?? undefined;
    if (body !== undefined && typeof body !== "string") throw new Error("unsupported body");
    const transport = url.protocol === "https:" ? https : http;
    return new Promise<Response>((resolve, reject) => {
      // Anything thrown while answering would otherwise end the process for every workspace.
      const respond = (res: http.IncomingMessage) => {
        // Handled from the start: an unread or cut off response must not go unheard.
        res.on("error", () => {});
        try {
          resolve(responseFrom(res, maxBytes));
        } catch (err) {
          res.destroy();
          reject(err);
        }
      };
      const request = transport.request(
        url,
        {
          method: init.method ?? "GET",
          headers: Object.fromEntries(new Headers(init.headers)),
          lookup: checkedLookup,
          agent: false,
          ...(init.signal ? { signal: init.signal } : {}),
        },
        respond,
      );
      request.setHeader("accept-encoding", "identity");
      request.on("upgrade", (_res, socket) => socket.destroy());
      request.on("error", reject);
      // Nothing is left waiting on a connection that closed without answering.
      request.on("close", () => reject(new Error("the endpoint closed the connection")));
      request.end(body);
    });
  };
}

export const endpointFetch = endpointRequest();

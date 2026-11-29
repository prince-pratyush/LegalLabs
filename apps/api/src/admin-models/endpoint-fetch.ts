import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

// A workspace's model endpoint is meant to be on a private network, so private addresses are
// allowed here. Cloud metadata and other link-local addresses never are, and redirects are
// refused so a prompt and its key go only where the administrator pointed them.

const refused = new BlockList();
refused.addSubnet("169.254.0.0", 16, "ipv4");
refused.addAddress("100.100.100.200", "ipv4");
refused.addSubnet("fe80::", 10, "ipv6");
refused.addAddress("fd00:ec2::254", "ipv6");

async function check(url: URL): Promise<void> {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("only http and https endpoints are allowed");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const found = isIP(host) ? [host] : (await lookup(host, { all: true })).map((a) => a.address);
  if (found.some((a) => refused.check(a, isIP(a) === 6 ? "ipv6" : "ipv4"))) {
    throw new Error("endpoint address is not allowed");
  }
}

export const endpointFetch: typeof fetch = async (input, init) => {
  await check(new URL(input instanceof Request ? input.url : input));
  return fetch(input, { ...init, redirect: "error" });
};

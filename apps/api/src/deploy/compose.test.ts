import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// What the Compose file promises about its containers; CI checks the running ones too.
const compose = readFileSync(
  new URL("../../../../infra/compose/compose.yaml", import.meta.url),
  "utf8",
);
const body = compose.slice(compose.indexOf("\nservices:\n"), compose.indexOf("\nnetworks:\n"));
const services = new Map(
  body
    .split(/^ {2}(?=[a-z][a-z-]*:$)/m)
    .slice(1)
    .map((block) => [block.slice(0, block.indexOf(":")), block]),
);
const block = (name: string) => services.get(name) ?? "";

describe("compose.yaml", () => {
  it("lets no container gain privileges (F-112)", () => {
    expect(services.size).toBeGreaterThanOrEqual(10);
    for (const [name, text] of services) {
      expect(text, name).toContain("security_opt: *no-new-privileges");
    }
  });

  it.each(["proxy", "api", "worker", "bootstrap", "admin", "ops", "objectstore", "docproc"])(
    "gives %s no Linux capabilities it does not need (F-112)",
    (name) => {
      expect(block(name)).toContain("cap_drop: *all");
    },
  );

  it("runs the object store as its own user, internals on loopback only (F-111)", () => {
    expect(block("objectstore")).toContain('user: "1000:1000"');
    expect(block("objectstore")).toContain("-ip=127.0.0.1 -ip.bind=127.0.0.1 -s3.ip.bind=0.0.0.0");
  });

  it("publishes on IPv4 only, so no client is mistaken for the gateway (F-114)", () => {
    const published = [...block("proxy").matchAll(/^ {6}- "(.+:(?:80|443))"$/gm)].map((m) => m[1]);
    expect(published).toHaveLength(2);
    for (const port of published) expect(port).toMatch(/^0\.0\.0\.0:/);
  });
});

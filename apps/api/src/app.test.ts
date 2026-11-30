import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { request as rawRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { createGateway } from "@legallabs/model-gateway";
import { afterAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { createAuth } from "./auth/auth.js";
import { createDrafts } from "./drafts/drafts.js";
import { createScimAdmin } from "./scim/admin.js";
import { createScim } from "./scim/service.js";
import { PASSWORD, seedMember, testDocuments, testPool, testThreads } from "./test-db.js";
import { seedScim } from "./test-scim.js";

const pool = testPool();
afterAll(() => pool.end());

function harness(ip = "203.0.113.9", webRoot?: string) {
  let time = 1_000_000;
  const app = createApp({
    auth: createAuth(pool),
    documents: testDocuments(pool),
    threads: testThreads(pool, testDocuments(pool)),
    drafts: createDrafts(pool, {
      gateway: createGateway({ providers: {}, recordUsage: async () => {} }),
    }),
    clientIp: () => ip,
    now: () => time,
    ...(webRoot ? { webRoot } : {}),
  });
  const login = (body: unknown) =>
    app.request("/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  const withCookie = (cookie: string) => ({ headers: { cookie } });
  return { app, login, withCookie, advance: (ms: number) => (time += ms) };
}

const cookieOf = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

describe("GET /healthz", () => {
  const app = (ready: () => Promise<unknown>) =>
    createApp({
      auth: createAuth(pool),
      documents: testDocuments(pool),
      threads: testThreads(pool, testDocuments(pool)),
      drafts: createDrafts(pool, {
        gateway: createGateway({ providers: {}, recordUsage: async () => {} }),
      }),
      clientIp: () => null,
      ready,
    });

  it("answers without a session once the database does", async () => {
    const res = await app(() => pool.query("select 1")).request("/healthz");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("says unavailable, and nothing about why, when it does not", async () => {
    const res = await app(async () => {
      throw new Error("password authentication failed");
    }).request("/healthz");
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ ok: false });
  });
});

describe("POST /auth/login", () => {
  it("sets the session cookie with every protection, and never returns the token", async () => {
    const m = await seedMember(pool);
    const res = await harness().login({ workspace: m.slug, email: m.email, password: PASSWORD });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ user_id: m.userId, workspace_id: m.workspaceId });
    const cookie = res.headers.get("set-cookie") ?? "";
    expect(cookie).toMatch(/^__Host-sid=[\w-]{43};/);
    for (const part of ["Max-Age=43200", "Path=/", "HttpOnly", "Secure", "SameSite=Lax"]) {
      expect(cookie).toContain(part);
    }
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("gives the same answer for a wrong password and an unknown workspace", async () => {
    const m = await seedMember(pool);
    const h = harness();
    const wrong = await h.login({ workspace: m.slug, email: m.email, password: "not it at all" });
    const unknown = await h.login({ workspace: "nope", email: m.email, password: PASSWORD });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(await wrong.json()).toEqual(await unknown.json());
    expect(wrong.headers.get("set-cookie")).toBeNull();
  });

  it("retires the session it replaces", async () => {
    const m = await seedMember(pool);
    const h = harness();
    const body = JSON.stringify({ workspace: m.slug, email: m.email, password: PASSWORD });
    const first = await h.login({ workspace: m.slug, email: m.email, password: PASSWORD });
    const second = await h.app.request("/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: cookieOf(first) },
      body,
    });
    expect((await h.app.request("/auth/session", h.withCookie(cookieOf(first)))).status).toBe(401);
    expect((await h.app.request("/auth/session", h.withCookie(cookieOf(second)))).status).toBe(200);
  });

  it("rejects a NUL byte instead of passing it to the database", async () => {
    const res = await harness().login({ workspace: "a", email: "b\0@c.d", password: "x" });
    expect(res.status).toBe(400);
  });

  it("rejects a malformed or oversized request without trying it", async () => {
    const h = harness();
    expect((await h.login("{not json")).status).toBe(400);
    expect((await h.login({ workspace: "a", email: "b@c.d" })).status).toBe(400);
    const huge = { workspace: "a", email: "b@c.d", password: "x".repeat(257) };
    expect((await h.login(huge)).status).toBe(400);
  });

  it("stops a sixth try on one account within the minute, even with the right password", async () => {
    const m = await seedMember(pool);
    const h = harness();
    for (let i = 0; i < 5; i++) {
      expect((await h.login({ workspace: m.slug, email: m.email, password: "nope" })).status).toBe(
        401,
      );
    }
    const blocked = await h.login({ workspace: m.slug, email: m.email, password: PASSWORD });
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);

    h.advance(60_000);
    const later = await h.login({
      workspace: m.slug,
      email: m.email.toUpperCase(),
      password: PASSWORD,
    });
    expect(later.status).toBe(200);
  });

  it("counts an account the same however the email is capitalised", async () => {
    const m = await seedMember(pool);
    const h = harness();
    for (const email of [m.email, m.email.toUpperCase(), m.email, m.email, m.email]) {
      await h.login({ workspace: m.slug, email, password: "nope" });
    }
    const blocked = await h.login({ workspace: m.slug, email: m.email, password: PASSWORD });
    expect(blocked.status).toBe(429);
  });

  it("stops an eleventh try from one address across different accounts", async () => {
    const h = harness();
    for (let i = 0; i < 10; i++) {
      await h.login({ workspace: "nope", email: `u${i}@example.test`, password: "nope" });
    }
    const blocked = await h.login({
      workspace: "nope",
      email: "u99@example.test",
      password: "nope",
    });
    expect(blocked.status).toBe(429);
  });
});

describe("a signed-in request", () => {
  const signIn = async () => {
    const m = await seedMember(pool);
    const h = harness();
    const res = await h.login({ workspace: m.slug, email: m.email, password: PASSWORD });
    return { m, h, cookie: cookieOf(res) };
  };

  it("sees who it is", async () => {
    const { m, h, cookie } = await signIn();
    const res = await h.app.request("/auth/session", h.withCookie(cookie));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ user_id: m.userId, workspace_id: m.workspaceId });
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("is refused without a cookie or with a made-up one", async () => {
    const h = harness();
    expect((await h.app.request("/auth/session")).status).toBe(401);
    const res = await h.app.request("/auth/session", h.withCookie("__Host-sid=made-up"));
    expect(res.status).toBe(401);
  });

  it("is refused after signing out, and the cookie is cleared", async () => {
    const { h, cookie } = await signIn();
    const out = await h.app.request("/auth/logout", { method: "POST", ...h.withCookie(cookie) });
    expect(out.status).toBe(204);
    expect(out.headers.get("set-cookie")).toMatch(/^__Host-sid=;.*Max-Age=0/);
    expect((await h.app.request("/auth/session", h.withCookie(cookie))).status).toBe(401);
  });
});

describe("a request from another site", () => {
  const post = (h: ReturnType<typeof harness>, origin?: string) =>
    h.app.request("http://localhost:8787/auth/logout", {
      method: "POST",
      headers: origin === undefined ? {} : { origin },
    });

  it("is refused when it would change something", async () => {
    const h = harness();
    for (const origin of ["https://evil.test", "http://localhost:9999", "null"]) {
      const res = await post(h, origin);
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: "FORBIDDEN_ORIGIN" });
    }
  });

  it("is allowed from the same origin or with no origin at all", async () => {
    const h = harness();
    expect((await post(h, "http://localhost:8787")).status).toBe(204);
    expect((await post(h)).status).toBe(204);
  });

  it("can still read", async () => {
    const h = harness();
    const res = await h.app.request("http://localhost:8787/auth/session", {
      headers: { origin: "https://evil.test" },
    });
    expect(res.status).toBe(401);
  });
});

describe("the web page", () => {
  const root = mkdtempSync(join(tmpdir(), "legallabs-web-"));
  writeFileSync(join(root, "index.html"), "<!doctype html><title>LegalLabs</title>");
  mkdirSync(join(root, "assets"));
  writeFileSync(join(root, "assets", "app-1a2b3c.js"), "export {};");

  it("is served from the same origin with a strict content policy", async () => {
    const h = harness("203.0.113.9", root);
    const res = await h.app.request("/");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("<title>LegalLabs</title>");
    expect(res.headers.get("content-security-policy")).toMatch(/^default-src 'self'/);
    expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("puts the same policy on API answers", async () => {
    const h = harness();
    const res = await h.app.request("/auth/session");
    expect(res.headers.get("content-security-policy")).toMatch(/^default-src 'self'/);
  });

  it("lets browsers keep hashed build files, but always rechecks the page", async () => {
    const h = harness("203.0.113.9", root);
    const asset = await h.app.request("/assets/app-1a2b3c.js");
    expect(asset.status).toBe(200);
    expect(asset.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect((await h.app.request("/")).headers.get("cache-control")).toBeNull();
  });

  it("answers a document link with the app, which then opens the viewer", async () => {
    const h = harness("203.0.113.9", root);
    for (const link of [
      "/documents/01933b8a-7c2e-7d4a-9f10-3c5e8b2a1d4f?page=2",
      "/d/01933b8a-7c2e-7d4a-9f10-3c5e8b2a1d4f/v/1?p=2",
      "/guest/accept",
    ]) {
      const res = await h.app.request(link);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("<title>LegalLabs</title>");
    }
  });

  it("doesn't hand out files outside its folder", async () => {
    const h = harness("203.0.113.9", root);
    expect((await h.app.request("/../package.json")).status).toBe(404);
    expect((await h.app.request("/%2e%2e/package.json")).status).toBe(404);
  });
});

describe("installable web app", () => {
  it("has the browser revalidate the worker, manifest and offline page on every load", async () => {
    const root = mkdtempSync(join(tmpdir(), "web-"));
    mkdirSync(join(root, "assets"));
    for (const name of ["sw.js", "manifest.webmanifest", "offline.html", "offline.css"]) {
      writeFileSync(join(root, name), "x");
    }
    const { app } = harness("203.0.113.9", root);
    for (const path of ["/sw.js", "/manifest.webmanifest", "/offline.html", "/offline.css"]) {
      const res = await app.request(path);
      expect(res.status).toBe(200);
      expect(res.headers.get("cache-control")).toBe("no-cache");
      expect(res.headers.get("content-security-policy")).toContain("default-src 'self'");
    }
    const manifest = await app.request("/manifest.webmanifest");
    expect(manifest.headers.get("content-type")).toContain("application/manifest+json");
  });
});

describe("session limits (SEC-008, SEC-009)", () => {
  const signedIn = async () => {
    const h = harness();
    const m = await seedMember(pool);
    const res = await h.login({ workspace: m.slug, email: m.email, password: PASSWORD });
    const age = (column: string, by: string) =>
      pool.query(`update core.session set ${column} = now() - $2::interval where user_id = $1`, [
        m.userId,
        by,
      ]);
    const session = (cookie: string) => h.app.request("/auth/session", h.withCookie(cookie));
    return { ...h, m, cookie: cookieOf(res), age, session };
  };

  it("ends a sign-in left unused past the idle limit, and not one in use", async () => {
    const s = await signedIn();
    await s.age("last_seen_at", "59 minutes");
    expect((await s.session(s.cookie)).status).toBe(200);
    // That use moved the mark, so another 59 minutes is fine.
    await s.age("last_seen_at", "59 minutes");
    expect((await s.session(s.cookie)).status).toBe(200);
    await s.age("last_seen_at", "61 minutes");
    expect((await s.session(s.cookie)).status).toBe(401);
  });

  it("swaps the cookie after an hour, honouring the old one for a moment only", async () => {
    const s = await signedIn();
    expect((await s.session(s.cookie)).headers.get("set-cookie")).toBeNull();
    await s.age("rotated_at", "61 minutes");
    const swapped = await s.session(s.cookie);
    const next = cookieOf(swapped);
    expect(next).not.toBe("");
    expect(next).not.toBe(s.cookie);
    expect((await s.session(next)).status).toBe(200);
    const late = await s.session(s.cookie);
    expect(late.status).toBe(200);
    expect(late.headers.get("set-cookie")).toBeNull();
    await s.age("previous_until", "1 second");
    expect((await s.session(s.cookie)).status).toBe(401);
    expect((await s.session(next)).status).toBe(200);
  });

  it("keeps the old cookie working while the new one has not arrived", async () => {
    const s = await signedIn();
    await s.age("rotated_at", "61 minutes");
    expect(cookieOf(await s.session(s.cookie))).not.toBe("");
    // As if that response was lost: nobody has presented the new token.
    expect((await s.session(s.cookie)).status).toBe(200);
    await s.age("previous_until", "1 second");
    expect((await s.session(s.cookie)).status).toBe(401);
  });

  it("does not count an open tab's own requests as use", async () => {
    const s = await signedIn();
    await s.age("last_seen_at", "59 minutes");
    await s.app.request("/api/v1/notifications/stream", s.withCookie(s.cookie));
    await s.app.request("/api/v1/runs/x/events", s.withCookie(s.cookie));
    await s.age("last_seen_at", "61 minutes");
    expect((await s.session(s.cookie)).status).toBe(401);
    const { rows } = await pool.query(
      "select last_seen_at < now() - interval '60 minutes' as idle from core.session where user_id = $1",
      [s.m.userId],
    );
    expect(rows[0]?.idle).toBe(true);
  });

  it("keeps the token of a session an add-in pane was given", async () => {
    const s = await signedIn();
    await createAuth(pool).pin(s.cookie.split("=")[1] ?? "");
    await s.age("rotated_at", "61 minutes");
    expect((await s.session(s.cookie)).headers.get("set-cookie")).toBeNull();
  });
});

describe("the address list (SEC-044)", () => {
  const from = (ip: string) =>
    createApp({
      auth: createAuth(pool),
      documents: testDocuments(pool),
      threads: testThreads(pool, testDocuments(pool)),
      drafts: createDrafts(pool, {
        gateway: createGateway({ providers: {}, recordUsage: async () => {} }),
      }),
      clientIp: () => ip,
      allowedIps: ["203.0.113.0/24"],
    });

  it("refuses everyone else, signed in or not, but still answers health checks", async () => {
    const m = await seedMember(pool);
    const body = JSON.stringify({ workspace: m.slug, email: m.email, password: PASSWORD });
    const login = { method: "POST", headers: { "content-type": "application/json" }, body };
    const inside = await from("203.0.113.9").request("/auth/login", login);
    expect(inside.status).toBe(200);
    const outside = from("198.51.100.7");
    expect((await outside.request("/auth/login", login)).status).toBe(403);
    const session = await outside.request("/auth/session", {
      headers: { cookie: cookieOf(inside) },
    });
    expect(session.status).toBe(403);
    expect((await outside.request("/healthz")).status).toBe(200);
  });
});

describe("the address list and SCIM (F-145)", () => {
  const app = (ip = "198.51.100.7") =>
    createApp({
      auth: createAuth(pool),
      documents: testDocuments(pool),
      threads: testThreads(pool, testDocuments(pool)),
      drafts: createDrafts(pool, {
        gateway: createGateway({ providers: {}, recordUsage: async () => {} }),
      }),
      scim: { service: createScim(pool), admin: createScimAdmin(pool) },
      clientIp: () => ip,
      allowedIps: ["203.0.113.0/24"],
    });
  const users = (token: string) =>
    app().request("/scim/v2/Users", { headers: { authorization: `Bearer ${token}` } });

  it("answers an identity provider outside it that SCIM's own list admits", async () => {
    const w = await seedScim(pool, { scim_ip_allowlist: ["198.51.100.0/24"] });
    expect((await users(w.token)).status).toBe(200);
  });

  it("stays closed outside it when SCIM has no list of its own, or another", async () => {
    for (const settings of [{}, { scim_ip_allowlist: [] }, { scim_ip_allowlist: ["192.0.2.1"] }]) {
      const w = await seedScim(pool, settings);
      expect((await users(w.token)).status).toBe(403);
    }
    expect((await users("scim_not-a-real-token")).status).toBe(401);
  });

  it("limits how often an address outside it may knock, and nobody inside", async () => {
    for (const [ip, then] of [
      ["198.51.100.7", 429],
      ["203.0.113.9", 401],
    ] as const) {
      const one = app(ip);
      for (let i = 0; i < 600; i++) await one.request("/scim/v2/Users");
      const res = await one.request("/scim/v2/Users");
      expect(res.status).toBe(then);
      if (then === 429) expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    }
  });

  it("opens nothing else, however the path is written", async () => {
    const server = serve({ fetch: app().fetch, port: 0, hostname: "127.0.0.1" });
    await new Promise((resolve) => server.once("listening", resolve));
    const { port } = server.address() as AddressInfo;
    // Sent as written: a client library would tidy the dots away.
    const get = (path: string) =>
      new Promise<{ status: number; realm: string; body: string }>((resolve, reject) => {
        const req = rawRequest({ port, host: "127.0.0.1", path }, (res) => {
          let body = "";
          res.on("data", (d) => {
            body += d;
          });
          res.on("end", () =>
            resolve({
              status: res.statusCode ?? 0,
              realm: String(res.headers["www-authenticate"] ?? ""),
              body,
            }),
          );
        });
        req.on("error", reject);
        req.end();
      });
    try {
      for (const path of [
        "/auth/session",
        "/scim/v2/../../auth/session",
        "/scim/v2/%2e%2e/%2e%2e/auth/session",
        "/scim/v2/.%2E/.%2E/auth/session",
        "/scim/v2\\..\\..\\auth\\session",
        "/scim/v2%2F..%2F..%2Fauth%2Fsession",
        "/scim/v2/..%2f..%2fauth%2fsession",
        "/scim/v2/..;/..;/auth/session",
        "//scim/v2/../../auth/session",
        "/scim/v2x",
        "/scim/v2%2fUsers",
        "/SCIM/v2/Users",
        "/api/v1/documents?next=/scim/v2/",
        "/api/v1/admin/scim",
      ]) {
        const res = await get(path);
        const refused = res.status === 403 && res.body.includes("IP_NOT_ALLOWED");
        // Or SCIM's own router took it, and asked for its own token.
        const scims = res.status === 401 && res.realm === 'Bearer realm="scim"';
        // Or the server would not read it at all.
        expect(refused || scims || res.status === 400, `${path}: ${res.status} ${res.body}`).toBe(
          true,
        );
      }
    } finally {
      server.close();
    }
  });
});

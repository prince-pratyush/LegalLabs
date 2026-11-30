import { serveStatic } from "@hono/node-server/serve-static";
import { PublicApi } from "@legallabs/contracts";
import { GatewayError } from "@legallabs/model-gateway";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { createCodeStore } from "./addins/codes.js";
import type { Language } from "./addins/language.js";
import { addinAuthRoutes, addinRoutes, type CountAddinUse } from "./addins/routes.js";
import type { AdminConnectors } from "./admin-models/connectors.js";
import type { AdminModels } from "./admin-models/models.js";
import { adminModelRoutes } from "./admin-models/routes.js";
import { agentRunHttp } from "./agent-runs/http.js";
import type { AgentRuns } from "./agent-runs/runs.js";
import type { Agents } from "./agents/agents.js";
import type { AgentSharing } from "./agents/config.js";
import { agentHttp } from "./agents/http.js";
import type { Nudges } from "./agents/nudges.js";
import { type Auth, type Client, type Principal, SESSION_SECONDS } from "./auth/auth.js";
import { createLimiter } from "./auth/limiter.js";
import { stepUpGate } from "./auth/mfa/gate.js";
import { mfaApiRoutes, mfaAuthRoutes } from "./auth/mfa/routes.js";
import type { Mfa } from "./auth/mfa/service.js";
import type { SsoAdmin } from "./auth/oidc/admin.js";
import { ssoAdminRoutes } from "./auth/oidc/admin-routes.js";
import { oidcRoutes } from "./auth/oidc/routes.js";
import type { Oidc } from "./auth/oidc/service.js";
import { MAX_PASSWORD_LENGTH } from "./auth/password.js";
import { viaOf } from "./auth/via.js";
import type { Ci } from "./ci/ci.js";
import { ciHttp } from "./ci/http.js";
import { commandCenterRoutes } from "./command-center/routes.js";
import type { CommandCenter } from "./command-center/service.js";
import type { Documents } from "./documents/documents.js";
import { documentRoutes } from "./documents/routes.js";
import type { Viewer } from "./documents/viewer.js";
import { viewerRoutes } from "./documents/viewer-routes.js";
import type { Drafts } from "./drafts/drafts.js";
import { draftHttp } from "./drafts/http.js";
import type { Chronologies } from "./facts/chronology.js";
import type { FactExtractions } from "./facts/extraction.js";
import type { Facts } from "./facts/facts.js";
import { factHttp } from "./facts/http.js";
import type { HorizonActions } from "./horizon/actions.js";
import type { Horizon } from "./horizon/horizon.js";
import { horizonHttp } from "./horizon/http.js";
import { emailHook } from "./inbound/hook.js";
import { slackHook } from "./inbound/slack-hook.js";
import type { EmailChannels } from "./intake/channels.js";
import { channelHttp } from "./intake/channels-http.js";
import { intakeHttp } from "./intake/http.js";
import type { Intake } from "./intake/intake.js";
import type { SlackChannels } from "./intake/slack-channels.js";
import type { Knowledge } from "./knowledge/knowledge.js";
import { knowledgeRoutes } from "./knowledge/routes.js";
import type { Library } from "./library/library.js";
import { libraryRoutes } from "./library/routes.js";
import { describeError } from "./log-error.js";
import type { Matters } from "./matters/matters.js";
import { matterRoutes } from "./matters/routes.js";
import type { MemoryModule } from "./memory/module.js";
import { memoryRoutes, styleRoutes } from "./memory/routes.js";
import type { Notifications } from "./notifications/notifications.js";
import { notificationRoutes } from "./notifications/routes.js";
import { outlookHttp } from "./outlook/http.js";
import type { Outlook } from "./outlook/outlook.js";
import { playbookHttp } from "./playbooks/http.js";
import type { Playbooks } from "./playbooks/playbooks.js";
import { publicApiRoutes, tokenGate, tokenLimiter } from "./public-api/routes.js";
import {
  type Caller,
  ipAllowed,
  looksLikeToken,
  type PublicApiService,
} from "./public-api/service.js";
import { retentionRoutes } from "./retention/routes.js";
import type { Retention } from "./retention/service.js";
import { reviewHttp } from "./reviews/http.js";
import type { Reviews } from "./reviews/reviews.js";
import type { ScimAdmin } from "./scim/admin.js";
import { scimAdminRoutes } from "./scim/admin-routes.js";
import { scimRoutes } from "./scim/routes.js";
import type { Scim } from "./scim/service.js";
import { guestAdminRoutes, guestPublicRoutes, guestRoutes } from "./spaces/guests-http.js";
import { spaceHttp } from "./spaces/http.js";
import type { SpaceModule } from "./spaces/module.js";
import { syncRoutes } from "./sync/routes.js";
import type { SyncService } from "./sync/service.js";
import { tableHttp } from "./tables/http.js";
import type { ReviewTables } from "./tables/module.js";
import { ASK_WINDOW_MS, type ThreadHttpOptions, threadHttp } from "./threads/http.js";
import { inviteRoutes, userAdminRoutes } from "./users/routes.js";
import type { Users } from "./users/users.js";
import { adminVaultRoutes, vaultRoutes } from "./vaults/routes.js";
import type { Vaults } from "./vaults/vaults.js";
import { webSearchHttp } from "./web/http.js";
import type { WebSources } from "./web/sources.js";
import { workflowHttp } from "./workflows/http.js";
import type { Workflows } from "./workflows/workflows.js";

const COOKIE = "sid";
const COOKIE_PREFIX: "host" = "host";
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
// Nothing inline and nothing from elsewhere, so injected text can't run as script.
const CONTENT_POLICY =
  "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'";
// An add-in page loads Office's script from Microsoft; who may frame it differs by page.
const officePolicy = (framedBy: string) =>
  [
    "default-src 'self'",
    "script-src 'self' https://appsforoffice.microsoft.com",
    "base-uri 'none'",
    "object-src 'none'",
    "form-action 'self'",
    `frame-ancestors ${framedBy}`,
  ].join("; ");
// The Word pane runs framed inside Word on the web.
const ADDIN_POLICY = officePolicy(
  "'self' https://*.office.com https://*.officeapps.live.com https://*.office365.com https://*.sharepoint.com https://*.microsoft365.com https://*.cloud.microsoft",
);
// Named hosts only: where Outlook on the web and new Outlook are served from.
const OUTLOOK_POLICY = officePolicy(
  "'self' https://outlook.office.com https://outlook.office365.com https://outlook.live.com https://outlook.cloud.microsoft",
);
// A sign-in dialog is a window of its own, never framed.
const DIALOG_POLICY = officePolicy("'none'");

function policyFor(path: string): string {
  if (path === "/addin/auth.html" || path === "/outlook/auth.html") return DIALOG_POLICY;
  if (path === "/addin" || path.startsWith("/addin/")) return ADDIN_POLICY;
  if (path === "/outlook" || path.startsWith("/outlook/")) return OUTLOOK_POLICY;
  return CONTENT_POLICY;
}
const BEARER = /^Bearer ([\w-]{20,100})$/;

// Capped so nobody can make the server hash a huge password.
const lookupText = (min: number, max: number) =>
  z
    .string()
    .min(min)
    .max(max)
    .refine((text) => !text.includes("\0"), "Postgres text cannot hold a NUL byte");

const loginBody = z.object({
  workspace: lookupText(1, 63),
  email: lookupText(3, 320),
  password: z.string().min(1).max(MAX_PASSWORD_LENGTH),
});

export interface AppOptions {
  auth: Auth;
  /** Second factors and passkeys; left out, password alone signs in and no MFA endpoints exist. */
  mfa?: Mfa;
  documents: Documents;
  threads: Omit<ThreadHttpOptions, "clientOf" | "now">;
  /** What the Outlook pane does with a message; needs `addin` for its sign-in. */
  outlook?: Outlook;
  /** Pages and files for the document viewer. */
  viewer?: Viewer;
  drafts: Drafts;
  /** Single sign-on through OIDC; left out, /auth/oidc is not mounted. */
  oidc?: Oidc;
  /** Optional, so harnesses that don't touch vaults needn't build one. */
  vaults?: Vaults;
  /** Optional in the same way as vaults. */
  tables?: ReviewTables;
  /** Optional, like vaults. */
  library?: Library;
  /** Matters, walls and their admin screens; optional like vaults. */
  matters?: Matters;
  /** Spaces, their tasks and templates; left out, those endpoints are not mounted. */
  spaces?: SpaceModule;
  /** The notifications hub; optional, like vaults. */
  notifications?: Notifications;
  /** Retention policies, holds and the recycle bin; left out, they are not mounted. */
  retention?: Retention;
  /** The Command Center reports; left out, /admin/analytics is not mounted. */
  commandCenter?: CommandCenter;
  /** Memories and writing styles; optional, like vaults. */
  memory?: MemoryModule;
  /** Models and connectors admin (ADM-005/006); optional, like vaults. */
  adminModels?: { models: AdminModels; connectors: AdminConnectors };
  /** Drive and SharePoint sync into vaults (CON-002); optional, like vaults. */
  sync?: SyncService;
  /** API tokens and the public endpoints they reach (ADM-009); left out, `cns_` tokens are refused. */
  publicApi?: PublicApiService;
  /** Public-law sources; left out, the knowledge endpoints are not mounted. */
  knowledge?: Knowledge;
  /** Web search settings; left out, /web-search is not mounted. */
  webSearch?: WebSources;
  /** Optional, so harnesses that don't touch playbooks needn't build one. */
  playbooks?: Playbooks;
  /** Playbook reviews; mounted only with playbooks. */
  reviews?: Reviews;
  /** Contract review agents and their queue; left out, /apps/ci is not mounted. */
  ci?: Ci;
  /** Intake request types and the triage queue; left out, /apps/intake is not mounted. */
  intake?: Intake;
  /** Fact tables for Spaces; left out, /apps/chronology is not mounted. */
  facts?: Facts;
  /** Horizon scans; left out, /horizon is not mounted. */
  horizon?: Horizon;
  /** Save, ask and draft from what a scan found. */
  horizonActions?: HorizonActions;
  /** Builds chronologies from fact tables. */
  chronologies?: Chronologies;
  /** Reads documents into fact tables. */
  factExtraction?: FactExtractions;
  /** Intake by email: its settings and the hook the mail server posts to, under /hooks. */
  emailChannels?: EmailChannels;
  /** Intake from Slack: its settings and the hook Slack posts to, under /hooks. */
  slackChannels?: SlackChannels;
  /** Agent and workflow runs: history, steps and signals. Left out, those endpoints are not mounted. */
  agentRuns?: AgentRuns;
  /** The Workflow Builder; left out, its endpoints are not mounted. */
  workflows?: Workflows;
  /** Agents: building, sharing, schedules and running. Left out, those endpoints are not mounted. */
  agents?: Agents;
  /** Admin switches for share approval; mounted with agents. */
  agentSharing?: AgentSharing;
  /** Suggests a shared agent for what someone is typing. */
  agentNudges?: Nudges;
  /** Setting up single sign-on; left out, those endpoints are not mounted. */
  sso?: SsoAdmin;
  /** Inviting and managing people; left out, those endpoints are not mounted. */
  users?: Users;
  /** SCIM 2.0 under /scim/v2 and its admin API; left out, neither is mounted. */
  scim?: { service: Scim; admin: ScimAdmin };
  /** What /healthz waits on; left out, it only says the process answers. */
  ready?: () => Promise<unknown>;
  /** The socket address only: forwarded headers can be forged by the caller. */
  clientIp: (c: Context) => string | null;
  /** CIDR blocks that may reach this install; empty means any. */
  allowedIps?: string[];
  now?: () => number;
  /** The built web app, served on the same origin so the session cookie needs no CORS. */
  webRoot?: string;
  /**
   * The Office add-ins: the shared sign-in, Word's tools and, when built, the panes under
   * /addin/ (Word) and /outlook/ (Outlook).
   */
  addin?: {
    /** Counts a tool's use for Command Center. */
    countUse?: CountAddinUse;
    language: Language;
    recordSignIn: (
      principal: Principal,
      client: Client,
      surface: "word" | "outlook",
    ) => Promise<void>;
    root?: string;
    outlookRoot?: string;
  };
}

export function createApp({
  auth,
  mfa,
  documents,
  threads,
  outlook,
  viewer,
  drafts,
  oidc,
  vaults,
  tables,
  library,
  matters,
  spaces,
  notifications,
  retention,
  commandCenter,
  memory,
  adminModels,
  sync,
  knowledge,
  webSearch,
  playbooks,
  reviews,
  ci,
  intake,
  facts,
  horizon,
  horizonActions,
  factExtraction,
  chronologies,
  emailChannels,
  slackChannels,
  agentRuns,
  workflows,
  agents,
  agentSharing,
  agentNudges,
  scim,
  users,
  sso,
  publicApi,
  clientIp,
  allowedIps = [],
  now = Date.now,
  ready,
  webRoot,
  addin,
}: AppOptions) {
  const perIp = createLimiter({ limit: 10, windowMs: 60_000, now });
  const perAccount = createLimiter({ limit: 5, windowMs: 60_000, now });
  const app = new Hono<{ Variables: { principal: Principal; caller?: Caller } }>();
  const apiLimiter = tokenLimiter(now);
  // Generous: a directory sync is bursty, and a provider tries again after Retry-After.
  const perScimOutsider = createLimiter({ limit: 600, windowMs: 60_000, now });

  const clientOf = (c: Context): Client => ({
    ip: clientIp(c),
    userAgent: c.req.header("user-agent") ?? null,
  });

  // The pane can't share the web cookie inside Word on the web, so it sends the token instead.
  const tokenOf = (c: Context) =>
    BEARER.exec(c.req.header("authorization") ?? "")?.[1] ??
    getCookie(c, COOKIE, COOKIE_PREFIX) ??
    null;

  app.use(async (c, next) => {
    await next();
    c.header("Content-Security-Policy", policyFor(c.req.path));
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
  });

  // The browser sends the cookie with a cross-site form post, so a write must come from this
  // host. A missing Origin is a non-browser client, which has no cookie of ours to borrow.
  app.use(async (c, next) => {
    const origin = c.req.header("origin");
    if (origin !== undefined && !SAFE_METHODS.has(c.req.method)) {
      const host = new URL(c.req.url).host;
      if (!URL.canParse(origin) || new URL(origin).host !== host) {
        return c.json(
          { code: "FORBIDDEN_ORIGIN", message: "This request came from another site." },
          403,
        );
      }
    }
    await next();
  });

  // SEC-044: with a list set, only those addresses are answered, signed in or not. Health checks
  // and signed webhooks come from elsewhere and have their own protection. So does SCIM, which
  // would otherwise stop removing people: it takes its own token, and from outside the list
  // only for a workspace whose own SCIM list admits the address.
  if (allowedIps.length) {
    app.use(async (c, next) => {
      // The same path the router matches on, so what is let by here can only reach SCIM.
      const path = c.req.path;
      const ip = clientIp(c);
      if (path !== "/healthz" && !path.startsWith("/hooks/") && !ipAllowed(ip, allowedIps)) {
        if (!(scim && (path === "/scim/v2" || path.startsWith("/scim/v2/")))) {
          return c.json({ code: "IP_NOT_ALLOWED", message: "This network isn't allowed." }, 403);
        }
        // Before its body is read or its token looked up.
        const wait = perScimOutsider.take(ip ?? "unknown");
        if (wait > 0) {
          c.header("Retry-After", String(wait));
          return c.json({ code: "RATE_LIMITED", message: "Too many requests." }, 429);
        }
      }
      await next();
    });
  }

  // A browser's cookie is swapped hourly. A pane's bearer token is left as it is.
  const refresh = async (c: Context, principal: Principal) => {
    const cookie = getCookie(c, COOKIE, COOKIE_PREFIX);
    if (!principal.stale || !cookie || cookie !== tokenOf(c)) return;
    const next = await auth.rotate(cookie);
    if (!next) return;
    setCookie(c, COOKIE, next, {
      prefix: COOKIE_PREFIX,
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
      path: "/",
      maxAge: SESSION_SECONDS,
    });
  };

  // For the container health check and the proxy: no session, no detail.
  app.get("/healthz", async (c) => {
    try {
      await ready?.();
      return c.json({ ok: true });
    } catch {
      return c.json({ ok: false }, 503);
    }
  });

  // Signed by the sender rather than signed in, so it comes before every session check.
  if (emailChannels) app.route("/hooks", emailHook(emailChannels, { clientIp, now }));
  if (slackChannels) app.route("/hooks", slackHook(slackChannels, { clientIp, now }));

  app.use("/auth/*", async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
  });

  const startSession = async (c: Context, token: string, maxAge = SESSION_SECONDS) => {
    const previous = getCookie(c, COOKIE, COOKIE_PREFIX);
    if (previous) await auth.logout(previous, clientOf(c));
    setCookie(c, COOKIE, token, {
      prefix: COOKIE_PREFIX,
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
      path: "/",
      maxAge,
    });
  };

  // A guest signs in with an emailed code, before there is any session to check.
  if (spaces) {
    app.route(
      "/guest",
      guestPublicRoutes({ guests: spaces.guests, clientOf, clientIp, startSession, now }),
    );
  }

  // Before the password-only login below, which it replaces when MFA is on.
  if (mfa) app.route("/auth", mfaAuthRoutes({ mfa, clientOf, clientIp, startSession, now }));

  app.post("/auth/login", bodyLimit({ maxSize: 4096 }), async (c) => {
    const parsed = loginBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request" }, 400);
    const attempt = parsed.data;

    // The address goes first, so one caller can't fill memory with account keys.
    const wait =
      perIp.take(clientIp(c) ?? "unknown") ||
      perAccount.take(`${attempt.workspace}|${attempt.email}`.toLowerCase());
    if (wait > 0) {
      c.header("Retry-After", String(wait));
      return c.json({ error: "too_many_attempts" }, 429);
    }

    const result = await auth.login(attempt, clientOf(c));
    if (!result) return c.json({ error: "invalid_credentials" }, 401);

    await startSession(c, result.token);
    return c.json({ user_id: result.principal.userId, workspace_id: result.principal.workspaceId });
  });

  app.post("/auth/logout", async (c) => {
    const token = tokenOf(c);
    if (token) await auth.logout(token, clientOf(c));
    deleteCookie(c, COOKIE, { prefix: COOKIE_PREFIX, secure: true, path: "/" });
    return c.body(null, 204);
  });

  app.get("/auth/session", async (c) => {
    const token = tokenOf(c);
    const principal = token ? await auth.resolve(token) : null;
    if (!principal) return c.json({ error: "unauthenticated" }, 401);
    await refresh(c, principal);
    return c.json({
      user_id: principal.userId,
      workspace_id: principal.workspaceId,
      // So the web app shows a guest their own screens, not ones that would all be refused.
      ...(principal.guest ? { guest: true } : {}),
    });
  });

  // An invited person has no session yet: the link is what vouches for them.
  if (users) app.route("/auth/invite", inviteRoutes(users, clientOf, clientIp, now));

  if (oidc) {
    app.route(
      "/auth/oidc",
      oidcRoutes({
        oidc,
        clientOf,
        now,
        signedIn: async (c, token) => {
          const previous = getCookie(c, COOKIE, COOKIE_PREFIX);
          if (previous) await auth.logout(previous, clientOf(c));
          setCookie(c, COOKIE, token, {
            prefix: COOKIE_PREFIX,
            httpOnly: true,
            secure: true,
            sameSite: "Lax",
            path: "/",
            maxAge: SESSION_SECONDS,
          });
        },
      }),
    );
  }

  if (addin) {
    app.route(
      "/auth/addin",
      addinAuthRoutes({
        auth,
        codes: createCodeStore(now),
        tokenOf,
        clientOf,
        recordSignIn: addin.recordSignIn,
        now,
      }),
    );
  }

  // The published contract is public: it names routes and shapes, never data.
  app.get("/api/v1/openapi.json", (c) => c.json(PublicApi.buildOpenApi()));

  app.use("/api/v1/*", async (c, next) => {
    const token = tokenOf(c);
    if (publicApi && token && looksLikeToken(token)) {
      const result = await publicApi.authenticate(token, clientIp(c));
      if (!result.ok) return c.json({ code: result.code, message: result.message }, result.status);
      c.set("principal", result.caller.principal);
      c.set("caller", result.caller);
    } else {
      // An open tab polls and reconnects on its own; none of that is the person using it.
      const passive =
        c.req.method === "GET" &&
        (c.req.path.startsWith("/api/v1/notifications") || /\/(events|sync)$/.test(c.req.path));
      const principal = token ? await auth.resolve(token, { passive }) : null;
      if (!principal) return c.json({ code: "UNAUTHENTICATED", message: "Sign in first." }, 401);
      // A guest is let into /api/v1/guest and nothing else: one rule here, not one per route.
      if (principal.guest && !c.req.path.startsWith("/api/v1/guest/")) {
        return c.json({ code: "FORBIDDEN", message: "Guests can't use this." }, 403);
      }
      // Only an add-in pane carries a session as a bearer header; the web app uses the cookie.
      const fromPane = BEARER.test(c.req.header("authorization") ?? "");
      const via = viaOf(fromPane, c.req.header("user-agent"), c.req.header("x-legallabs-client"));
      c.set("principal", via ? { ...principal, via } : principal);
    }
    await next();
    c.header("Cache-Control", "no-store");
    // Swapped as the answer leaves, so a slow request doesn't strand the browser's other ones.
    const signedIn = c.get("principal") as Principal | undefined;
    if (signedIn) await refresh(c, signedIn);
  });
  // Right after sign-in, so a token never reaches a route the published spec doesn't list.
  if (publicApi) app.use("/api/v1/*", tokenGate(publicApi, clientOf, apiLimiter));
  // Retention changes, legal holds and guest organisations need a fresh second factor (SEC-007).
  if (mfa) app.use("/api/v1/*", stepUpGate(mfa, now));

  if (mfa) app.route("/api/v1/mfa", mfaApiRoutes({ mfa, clientOf, now }));
  // Before the routes people use, so a token's read of /vaults gets the public shape.
  if (publicApi) {
    app.route(
      "/api/v1",
      publicApiRoutes({
        api: publicApi,
        vaults,
        clientOf,
        now,
        ...(mfa ? { hasFactor: (p: Principal) => mfa.hasFactor(p) } : {}),
      }),
    );
  }
  if (viewer) app.route("/api/v1/documents", viewerRoutes(viewer, clientOf));
  app.route("/api/v1/documents", documentRoutes(documents, clientOf));
  // One budget of model calls per person, whether they ask a thread or draft playbook rules.
  const asks = createLimiter({
    limit: threads.asksPerWindow ?? 20,
    windowMs: ASK_WINDOW_MS,
    now,
  });
  // Before threads, so a table run's cancel is handled here and a thread run's falls through.
  if (tables) app.route("/api/v1", tableHttp({ ...tables, clientOf, asks }));
  // Also before threads: an agent or workflow run is cancelled by telling its engine.
  if (agentRuns) app.route("/api/v1", agentRunHttp(agentRuns, clientOf));
  app.route("/api/v1", threadHttp({ ...threads, asks, clientOf, now }));
  app.route("/api/v1", draftHttp(drafts, clientOf));
  if (vaults) {
    app.route("/api/v1/vaults", vaultRoutes(vaults, clientOf));
    app.route("/api/v1/admin/vaults", adminVaultRoutes(vaults, clientOf));
  }
  if (playbooks) app.route("/api/v1", playbookHttp(playbooks, clientOf, asks));
  if (reviews) app.route("/api/v1", reviewHttp(reviews, clientOf, asks));
  if (ci) app.route("/api/v1", ciHttp(ci, clientOf, asks));
  if (intake) app.route("/api/v1", intakeHttp(intake, clientOf));
  if (facts) app.route("/api/v1", factHttp(facts, clientOf, factExtraction, asks, chronologies));
  if (horizon) app.route("/api/v1", horizonHttp(horizon, clientOf, horizonActions, asks));
  if (webSearch) app.route("/api/v1", webSearchHttp(webSearch, clientOf));
  if (emailChannels || slackChannels) {
    const channels = {
      ...(emailChannels ? { email: emailChannels } : {}),
      ...(slackChannels ? { slack: slackChannels } : {}),
    };
    app.route("/api/v1", channelHttp(channels, clientOf));
  }
  if (workflows) app.route("/api/v1", workflowHttp(workflows, clientOf));
  if (agents)
    app.route(
      "/api/v1",
      agentHttp({ agents, runs: agentRuns, sharing: agentSharing, nudges: agentNudges, clientOf }),
    );
  if (scim) {
    app.route("/api/v1", scimAdminRoutes(scim.admin, clientOf));
    const outside = (ip: string | null) => !ipAllowed(ip, allowedIps);
    app.route("/scim/v2", scimRoutes(scim.service, clientOf, outside));
  }
  // Before the models admin, which also lists roles but for fewer people.
  if (users) app.route("/api/v1", userAdminRoutes(users, clientOf, now));
  if (sso) app.route("/api/v1", ssoAdminRoutes(sso, clientOf, now));
  if (library) app.route("/api/v1/library", libraryRoutes(library, clientOf));
  if (matters) app.route("/api/v1", matterRoutes(matters, clientOf));
  if (spaces) {
    app.route("/api/v1", spaceHttp(spaces, clientOf));
    app.route("/api/v1", guestAdminRoutes(spaces.guests, clientOf));
    app.route("/api/v1", guestRoutes(spaces.guests, clientOf));
  }
  if (notifications) app.route("/api/v1", notificationRoutes(notifications, clientOf, { now }));
  if (retention) app.route("/api/v1", retentionRoutes(retention, clientOf));
  if (adminModels)
    app.route("/api/v1", adminModelRoutes(adminModels.models, adminModels.connectors, clientOf));
  if (sync) app.route("/api/v1", syncRoutes(sync, clientOf));
  if (commandCenter) app.route("/api/v1", commandCenterRoutes(commandCenter, clientOf));
  if (memory) {
    app.route("/api/v1", memoryRoutes(memory.memories, clientOf, { now }));
    app.route("/api/v1", styleRoutes(memory.styles, clientOf));
  }
  if (addin) app.route("/api/v1/addin", addinRoutes(addin.language, now, addin.countUse));
  if (outlook) app.route("/api/v1/addins/outlook", outlookHttp(outlook, clientOf, now));
  if (addin?.root) {
    app.get("/addin/*", serveStatic({ root: addin.root, rewriteRequestPath: (p) => p.slice(6) }));
  }
  if (addin?.outlookRoot) {
    app.get(
      "/outlook/*",
      serveStatic({ root: addin.outlookRoot, rewriteRequestPath: (p) => p.slice(8) }),
    );
  }
  if (knowledge) app.route("/api/v1/knowledge", knowledgeRoutes(knowledge));
  if (webRoot) {
    // A deep link to a document loads the app, which then opens the viewer.
    app.get("/documents/*", serveStatic({ root: webRoot, path: "index.html" }));
    app.get("/d/*", serveStatic({ root: webRoot, path: "index.html" }));
    // Where an invitation link points.
    app.get("/guest/accept", serveStatic({ root: webRoot, path: "index.html" }));
    // The same names every release, so the browser asks again each time.
    for (const path of ["/sw.js", "/manifest.webmanifest", "/offline.html", "/offline.css"]) {
      app.use(path, async (c, next) => {
        await next();
        if (c.res.status === 200) c.header("Cache-Control", "no-cache");
      });
    }
    // Build files carry a hash of their content in the name, so a copy never goes stale.
    app.use("/assets/*", async (c, next) => {
      await next();
      if (c.res.status === 200) c.header("Cache-Control", "public, max-age=31536000, immutable");
    });
    app.get("*", serveStatic({ root: webRoot }));
  }

  // A synced vault is read-only: the database refuses the write, and this says so plainly.
  app.onError((err, c) => {
    if ((err as { message?: string }).message === "VAULT_READ_ONLY") {
      return c.json(
        {
          code: "VAULT_READ_ONLY",
          message: "This vault mirrors a connected folder and can't be changed here.",
        },
        409,
      );
    }
    if (err instanceof HTTPException) return err.getResponse();
    if (err instanceof GatewayError && (err.refused || err.code === "SETTINGS_UNAVAILABLE")) {
      return err.refused
        ? c.json({ code: "MODEL_NOT_ALLOWED", message: err.message }, 403)
        : c.json({ code: "MODEL_UNAVAILABLE", message: err.message }, 503);
    }
    // Not the object itself: a database error's properties quote the failing row.
    console.error(describeError(err));
    return c.text("Internal Server Error", 500);
  });

  return app;
}

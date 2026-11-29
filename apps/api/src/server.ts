import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { getConnInfo } from "@hono/node-server/conninfo";
import { embedderFromEnv, rerankerFromEnv } from "@legallabs/embed";
import { createIngest, type Scanner, scannerFromEnv } from "@legallabs/ingest";
import { createItemText, createScanners } from "@legallabs/knowledge";
import { gatewayOptionsFromEnv } from "@legallabs/model-gateway";
import { type ObjectStore, objectStoreFromEnv } from "@legallabs/storage";
import pg from "pg";
import { createSignInAudit } from "./addins/audit.js";
import { createLanguage } from "./addins/language.js";
import { createAddinUsage } from "./addins/usage.js";
import { createAdminConnectors } from "./admin-models/connectors.js";
import { httpDiscovery } from "./admin-models/discovery.js";
import { createWorkspaceGateway } from "./admin-models/gateway.js";
import { createAdminModels } from "./admin-models/models.js";
import { createSecretBox } from "./admin-models/secrets.js";
import { schedulerFromEnv } from "./agent-runs/engine.js";
import { createRunStack } from "./agent-runs/stack.js";
import { createAgents } from "./agents/agents.js";
import { createAgentSharing } from "./agents/config.js";
import { createContextPort } from "./agents/context.js";
import { createNudges } from "./agents/nudges.js";
import { createApp } from "./app.js";
import { createAnchorJob } from "./audit/anchor-job.js";
import { createAuth, idleMinutes } from "./auth/auth.js";
import { mfaFromEnv, mfaStartupCheck } from "./auth/mfa/config.js";
import { createSsoAdmin } from "./auth/oidc/admin.js";
import { createOidcProviders } from "./auth/oidc/providers.js";
import { createOidc } from "./auth/oidc/service.js";
import { createCi } from "./ci/ci.js";
import {
  addressListWarning,
  allowedIpsFromEnv,
  createClientIp,
  trustedProxiesFromEnv,
} from "./client-ip.js";
import { createAnalyticsJob } from "./command-center/job.js";
import { createCommandCenter } from "./command-center/service.js";
import { assertRestrictedRole } from "./database-role.js";
import { asWorker } from "./db.js";
import { publicBuckets } from "./deploy/buckets.js";
import { assertNoIncompleteRestore, assertSafeDeployment } from "./deploy/posture.js";
import { createDocuments } from "./documents/documents.js";
import { createViewer } from "./documents/viewer.js";
import { createIngestWorker } from "./documents/worker.js";
import { createDrafts } from "./drafts/drafts.js";
import { createChronologies } from "./facts/chronology.js";
import { createFactExtractions } from "./facts/extraction.js";
import { createFacts } from "./facts/facts.js";
import { createHorizonActions } from "./horizon/actions.js";
import { createHorizon } from "./horizon/horizon.js";
import { createHorizonRefresh } from "./horizon/refresh.js";
import { createEmailProcessor } from "./inbound/processor.js";
import { createSlackProcessor } from "./inbound/slack-processor.js";
import { createEmailChannels } from "./intake/channels.js";
import { createIntake } from "./intake/intake.js";
import { createSlackApi } from "./intake/slack-api.js";
import { createSlackChannels } from "./intake/slack-channels.js";
import { createIntakeWorker } from "./intake/worker.js";
import { createKnowledge } from "./knowledge/knowledge.js";
import { knowledgePort } from "./knowledge/port.js";
import { createLibrary } from "./library/library.js";
import { createTemplatePort } from "./library/port.js";
import { createSmtpEmailProvider, type SmtpConfig, smtpConfigFromEnv } from "./mail/smtp.js";
import { guestsInUse, mailStartupCheck } from "./mail/startup.js";
import { createMatters } from "./matters/matters.js";
import { createMemoryModule } from "./memory/module.js";
import { createMemoryPurgeJob } from "./memory/purge.js";
import { createLogEmailProvider } from "./notifications/email-port.js";
import { createEmailWorker } from "./notifications/email-worker.js";
import { createNotifications } from "./notifications/notifications.js";
import { createPurgeJob } from "./notifications/purge.js";
import { registerThreadActions } from "./notifications/register.js";
import { createOutlook } from "./outlook/outlook.js";
import { createPlaybooks } from "./playbooks/playbooks.js";
import { createPublicApi } from "./public-api/service.js";
import { createRetentionSweepJob } from "./retention/job.js";
import { createRetention } from "./retention/service.js";
import { createReviews } from "./reviews/reviews.js";
import { validatorFromEnv } from "./reviews/soffice.js";
import { createRunLog } from "./runs/log.js";
import { createScimAdmin } from "./scim/admin.js";
import { createScim } from "./scim/service.js";
import { emailGuestMailer, noGuestMail } from "./spaces/guests.js";
import { createSpaceModule } from "./spaces/module.js";
import { spaceNotifier } from "./spaces/notify.js";
import { createSyncModule } from "./sync/module.js";
import { createReviewTables } from "./tables/module.js";
import { createThreads } from "./threads/threads.js";
import { createUsers } from "./users/users.js";
import { createVaultPort } from "./vaults/port.js";
import { createRetentionJob } from "./vaults/retention.js";
import { createVaults } from "./vaults/vaults.js";
import { createPageFetcher } from "./web/fetcher.js";
import { webSearchFromEnv } from "./web/searxng.js";
import { createWebSources } from "./web/sources.js";
import { createWorkflows } from "./workflows/workflows.js";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("DATABASE_URL is not set");
  process.exit(1);
}

const pool = new pg.Pool({ connectionString: databaseUrl, max: 5 });
// Without a listener, a dropped idle connection would take the whole process down.
pool.on("error", (err) => console.error(`database connection lost: ${err.message}`));

try {
  await assertRestrictedRole(pool);
  await assertNoIncompleteRestore(pool);
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}

let store: ObjectStore;
try {
  store = objectStoreFromEnv(process.env);
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}

// Mail carries guest sign-in codes and notification emails. Checked before anything starts.
let smtpConfig: SmtpConfig | null;
try {
  smtpConfig = smtpConfigFromEnv(process.env);
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
const mailCheck = mailStartupCheck(process.env, {
  configured: smtpConfig !== null,
  guests: smtpConfig ? false : await guestsInUse(pool),
});
if (mailCheck.action === "refuse") {
  console.error(mailCheck.message);
  process.exit(1);
}
if (mailCheck.action === "warn") console.warn(mailCheck.message);
// SEC-002: in production, unchanged defaults, an unprotected table or an open bucket stop here.
try {
  await assertSafeDeployment(process.env, pool, () => publicBuckets(process.env));
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
const smtp = smtpConfig ? createSmtpEmailProvider(smtpConfig) : null;
// A mail server that is down now may be back later, so this reports and carries on.
smtp?.verify().catch((err: Error) => console.error(`mail server check failed: ${err.name}`));

// Optional: without a model server, search is keywords only.
const embedder = embedderFromEnv(process.env);
const documents = createDocuments(pool, {
  store,
  embedder,
  reranker: rerankerFromEnv(process.env),
});
let scanner: Scanner;
try {
  scanner = scannerFromEnv(process.env);
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}

const worker = createIngestWorker(pool, {
  store,
  scanner,
  embedder,
  ingest: createIngest(process.env.DOCPROC_URL ? { docprocUrl: process.env.DOCPROC_URL } : {}),
  log: (line) => console.log(line),
});
worker.start();
const retention = createRetentionJob(pool, { store, log: (line) => console.log(line) });
retention.start();
// Daily audit anchors, written outside the database (06-security 9.1). Point S3_ANCHOR_BUCKET at
// a bucket with Object Lock in compliance mode; without it they go under audit-anchors/ in the
// content bucket, which proves nothing against someone who can write that bucket.
const anchorJob = createAnchorJob(pool, {
  store: process.env.S3_ANCHOR_BUCKET
    ? objectStoreFromEnv({ ...process.env, S3_BUCKET: process.env.S3_ANCHOR_BUCKET })
    : store,
  log: (line) => console.log(line),
});
anchorJob.start();
// The Command Center's charts read a rollup that only this job rebuilds, six-hourly (ADR-087);
// it also removes expired event exports.
const analyticsJob = createAnalyticsJob(pool, { store, log: (line) => console.log(line) });
analyticsJob.start();
const allowedIps = allowedIpsFromEnv(process.env);
if (allowedIps.length) console.log(`answering only these addresses: ${allowedIps.join(", ")}`);
const addressWarning = addressListWarning(allowedIps);
if (addressWarning) console.warn(addressWarning);
// Signed-in sessions end after this long unused; open streams end with them.
const sessionIdle = idleMinutes(process.env.LEGALLABS_SESSION_IDLE_MINUTES);
const notifications = createNotifications(pool, { idleMinutes: sessionIdle });
const notifier = notifications.notifier;
// The policy-driven sweep (ADM-004): bins what a retention policy has expired, empties the bin
// after 30 days, deletes the stored files and warns owners. It also carries out a vault's own
// retention setting; the job above only empties the vault bin.
const retentionSweep = createRetentionSweepJob(pool, {
  store,
  notifications: notifier,
  log: (line) => console.log(line),
});
retentionSweep.start();
const notificationPurge = createPurgeJob(notifications, { log: (line) => console.log(line) });
notificationPurge.start();
// Without a mail server, notification mail goes to the log; links use the public web address.
const emailWorker = createEmailWorker(pool, {
  provider: smtp ?? createLogEmailProvider((line) => console.log(line)),
  baseUrl: process.env.LEGALLABS_PUBLIC_URL || "http://localhost:5173",
  log: (line) => console.log(line),
});
emailWorker.start();
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  // A job cut off mid-read is picked up again once its lease runs out.
  process.once(
    signal,
    () =>
      void Promise.all([
        worker.stop(),
        retention.stop(),
        anchorJob.stop(),
        analyticsJob.stop(),
        retentionSweep.stop(),
        notificationPurge.stop(),
        memoryPurge.stop(),
        emailWorker.stop(),
        syncModule.stop(),
      ]).finally(() => process.exit(0)),
  );
}
// Without LEGALLABS_SECRETS_KEY keys and tokens can't be stored, so those calls answer 503.
const secrets = process.env.LEGALLABS_SECRETS_KEY
  ? createSecretBox(process.env.LEGALLABS_SECRETS_KEY)
  : undefined;
const gateway = createWorkspaceGateway(pool, {
  ...gatewayOptionsFromEnv(process.env),
  ...(secrets ? { secrets } : {}),
  // A no-op: usage goes on the answer's message row, so it is saved or rolled back with it.
  recordUsage: async () => {},
});

// The web app's build, when present, so the demo runs from one server on one origin.
const webRoot = fileURLToPath(new URL("../../web/dist", import.meta.url));

// The Word add-in's pane, served under /addin/ when built.
const addinRoot = fileURLToPath(new URL("../../word-addin/dist", import.meta.url));
// The Outlook add-in's pane, served under /outlook/ when built.
const outlookRoot = fileURLToPath(new URL("../../outlook-addin/dist", import.meta.url));
const log = createRunLog(pool);
// Runs live in this process, so any left unfinished by the last one can never finish.
// One API process per database for now; several would need a lease per run.
const orphaned = await asWorker(pool, async (db) => {
  const { rows } = await db.query<{ n: number }>("select work.fail_orphaned_runs(now()) n");
  return rows[0]?.n ?? 0;
});
if (orphaned > 0) console.log(`marked ${orphaned} unfinished runs as failed`);
// Cells those runs left queued or running go back to waiting.
await asWorker(pool, (db) => db.query("select work.rt_reset_orphaned_cells()"));
const cellsInFlight = Number(process.env.LEGALLABS_TABLE_CELLS_IN_FLIGHT);
const vaults = createVaultPort(pool);
const knowledgeStore = createKnowledge(pool, { embedder });
const knowledge = knowledgePort(knowledgeStore);
const memory = createMemoryModule(pool, {
  gateway,
  // PDF, Word and text samples, read the same way uploaded files are.
  read: createIngest(process.env.DOCPROC_URL ? { docprocUrl: process.env.DOCPROC_URL } : {}),
});
const vaultService = createVaults(pool, { documents, store, notifier });
// Drive and SharePoint sync into vaults (CON-002), run by its own scheduler.
const syncModule = createSyncModule(pool, {
  ...(secrets ? { secrets } : {}),
  vaults: vaultService,
  notifier,
  documentsFor: (p) =>
    createDocuments(p, { store, embedder, reranker: rerankerFromEnv(process.env) }),
  log: (line) => console.log(line),
});
syncModule.scheduler?.start();
const adminModels = {
  models: createAdminModels(pool, secrets ? { secrets } : {}),
  connectors: createAdminConnectors(pool, {
    ...(secrets ? { secrets } : {}),
    discovery: httpDiscovery,
  }),
};
const memoryPurge = createMemoryPurgeJob(memory.memories, { log: (line) => console.log(line) });
memoryPurge.start();
// Off unless LEGALLABS_SEARXNG_URL is set, and then per workspace until an administrator turns it
// on. A half-set configuration throws here.
const webSearch = createWebSources(pool, {
  provider: webSearchFromEnv(process.env),
  fetcher: createPageFetcher(),
});
// Fetched pages are kept a day.
const purgeWebPages = () =>
  void webSearch
    .purge()
    .catch((err: unknown) =>
      console.error(`web page purge failed: ${err instanceof Error ? err.name : "unknown"}`),
    );
purgeWebPages();
setInterval(purgeWebPages, 60 * 60_000).unref();
const threadService = createThreads(pool, {
  gateway,
  documents,
  log,
  vaults,
  knowledge,
  web: webSearch,
  notifier,
  personalisation: memory.personalisation,
  store,
});
registerThreadActions(notifications.actions, threadService);
const asks = Number(process.env.LEGALLABS_ASKS_PER_10_MIN);

const scheduler = await schedulerFromEnv();
const agents = createAgents(pool, {
  attachments: createContextPort(pool),
  documents,
  ...(scheduler ? { scheduler } : {}),
});
// Agent, workflow and Space task runs: the model through the gateway, tools through the policy.
const runStack = await createRunStack(pool, {
  gateway,
  documents,
  agents,
  connectors: adminModels.connectors,
});
const { agentRuns } = runStack;

const tables = createReviewTables(pool, {
  gateway,
  documents,
  log,
  notifier,
  syncLog: (line) => console.log(line),
  ...(Number.isInteger(cellsInFlight) && cellsInFlight > 0 ? { cellsInFlight } : {}),
});
// Tables over a vault with sync on pick up new files on this schedule, each as its owner.
tables.sync.start();
process.once("SIGTERM", () => void tables.sync.stop());
process.once("SIGINT", () => void tables.sync.stop());

const reviews = createReviews(pool, {
  gateway,
  notifier,
  store,
  log,
  // A local model serves about two calls at once; raise it for a hosted provider.
  parallelism: Number(process.env.LEGALLABS_REVIEW_PARALLELISM) || 2,
  // A run stops here and keeps what it finished.
  maxCostUsd: Number(process.env.LEGALLABS_REVIEW_MAX_COST_USD) || 5,
  validate: validatorFromEnv(process.env),
});
// Contract review queues: each queued contract is reviewed as its agent's owner.
const ci = createCi(pool, { reviews, notifier, log: (line) => console.log(line) });
ci.start();
process.once("SIGTERM", () => void ci.stop());
process.once("SIGINT", () => void ci.stop());
// Reads documents into Spaces' fact tables, each as the person who asked.
const factExtraction = createFactExtractions(pool, {
  gateway,
  log,
  print: (line) => console.log(line),
});
factExtraction.start();
process.once("SIGTERM", () => void factExtraction.stop());
process.once("SIGINT", () => void factExtraction.stop());
// Hourly horizon scans, each as its owner. A source is only asked once a workspace has turned
// scanning on and someone has made a scan.
const horizonRefresh = createHorizonRefresh(pool, {
  gateway,
  scanners: createScanners({ userAgent: process.env.KNOWLEDGE_USER_AGENT }),
  print: (line) => console.log(line),
});
horizonRefresh.start();
process.once("SIGTERM", () => void horizonRefresh.stop());
process.once("SIGINT", () => void horizonRefresh.stop());
// Attachments sent in with requests queue for ingest like any other upload.
const intake = createIntake(pool, { documents, notifier });
// Intake by email: mail posted to /hooks waits in a queue that this reads. Channels need the
// secrets key, so without it nothing can be posted.
const emailChannels = createEmailChannels(pool, secrets ? { secrets } : {});
const emailProcessor = createEmailProcessor(pool, {
  documents,
  scanner,
  log: (line) => console.log(line),
});
emailProcessor.start();
process.once("SIGTERM", () => void emailProcessor.stop());
process.once("SIGINT", () => void emailProcessor.stop());
// Intake from Slack works the same way. Nothing is sent to or fetched from Slack until a
// channel has been given a bot token.
const slackApi = createSlackApi();
const slackChannels = createSlackChannels(pool, secrets ? { secrets } : {});
const slackProcessor = createSlackProcessor(pool, {
  documents,
  scanner,
  api: slackApi,
  ...(secrets ? { secrets } : {}),
  log: (line) => console.log(line),
});
slackProcessor.start();
process.once("SIGTERM", () => void slackProcessor.stop());
process.once("SIGINT", () => void slackProcessor.stop());
// Classifies and routes intake requests, and mails requesters. Without a mail server the
// mail waits in its queue.
const intakeWorker = createIntakeWorker(pool, {
  gateway,
  store,
  notifier,
  ...(smtp ? { mail: { provider: smtp } } : {}),
  ...(secrets ? { slack: { api: slackApi, secrets } } : {}),
  log: (line) => console.log(line),
});
intakeWorker.start();
process.once("SIGTERM", () => void intakeWorker.stop());
process.once("SIGINT", () => void intakeWorker.stop());

const drafts = createDrafts(pool, { gateway, templates: createTemplatePort(pool) });
const horizonActions = createHorizonActions(pool, {
  documents,
  vaults: vaultService,
  threads: threadService,
  drafts,
  text: createItemText({ userAgent: process.env.KNOWLEDGE_USER_AGENT }),
});

const mfaOption = mfaFromEnv(process.env, pool);
const mfaCheck = mfaStartupCheck(process.env, mfaOption.mfa !== undefined);
if (mfaCheck.action === "refuse") {
  console.error(mfaCheck.message);
  process.exit(1);
}
if (mfaCheck.action === "warn") console.warn(mfaCheck.message);
const publicUrl = process.env.LEGALLABS_PUBLIC_URL || "http://localhost:5173";
// Plain http and private addresses, for a local IdP only; never in production.
const oidcPolicy = {
  insecureDev: process.env.OIDC_INSECURE_DEV === "1" && process.env.NODE_ENV !== "production",
};
const oidcSecrets = secrets ? { secrets } : {};
const app = createApp({
  ready: () => pool.query("select 1"),
  agentRuns,
  scim: { service: createScim(pool), admin: createScimAdmin(pool) },
  // Without a mail server an invitation link is shown once to the administrator.
  users: createUsers(pool, {
    baseUrl: process.env.LEGALLABS_PUBLIC_URL || "http://localhost:5173",
    ...(smtp ? { mail: smtp } : {}),
  }),
  publicApi: createPublicApi(pool),
  // Retention policies, legal holds and the recycle bin (ADM-004).
  retention: createRetention(pool, { store, notifications: notifier }),
  workflows: createWorkflows(pool, {
    documents,
    agentRuns,
    // Explicit models on a block must be ones this install can actually route to.
    allowedModels: () => [
      ...new Set(
        (["synthesize", "read_extract", "draft_edit"] as const).flatMap((t) =>
          gateway.models(t).map((m) => m.id),
        ),
      ),
    ],
  }),
  agents,
  agentSharing: createAgentSharing(pool),
  agentNudges: createNudges(pool),
  auth: createAuth(pool, { idleMinutes: sessionIdle }),
  ...mfaOption,
  oidc: createOidc(pool, {
    ...(mfaOption.mfa ? { secondFactor: mfaOption.mfa.secondStep } : {}),
    baseUrl: publicUrl,
    policy: oidcPolicy,
    ...oidcSecrets,
  }),
  sso: createSsoAdmin(pool, {
    providers: createOidcProviders(pool, { ...oidcPolicy, ...oidcSecrets }),
    baseUrl: publicUrl,
    policy: oidcPolicy,
    ...oidcSecrets,
  }),
  documents,
  // Usage and outcome reports for admin.reporting (CMD-001..003).
  commandCenter: createCommandCenter(pool, { store }),
  vaults: vaultService,
  sync: syncModule.service,
  threads: {
    threads: threadService,
    log,
    gateway,
    vaults,
    knowledge,
    web: webSearch,
    ...(Number.isInteger(asks) && asks > 0 ? { asksPerWindow: asks } : {}),
  },
  viewer: createViewer(pool, store, documents),
  playbooks: createPlaybooks(pool, { gateway }),
  notifications,
  memory,
  adminModels,
  reviews,
  ci,
  intake,
  facts: createFacts(pool),
  chronologies: createChronologies(pool),
  factExtraction,
  horizon: createHorizon(pool),
  horizonActions,
  emailChannels,
  slackChannels,
  drafts,
  knowledge: knowledgeStore,
  webSearch,
  library: createLibrary(pool),
  matters: createMatters(pool),
  spaces: runStack.attach(
    createSpaceModule(pool, {
      runs: runStack.taskRuns,
      notifier: spaceNotifier(notifier),
      guest: { mailer: smtp ? emailGuestMailer(smtp) : noGuestMail },
      // The workspace may let a Space hold resources from another matter.
      allowMatterMismatch: async (db) =>
        (
          await db.query<{ ok: boolean }>(
            "select coalesce((select allow_matter_mismatch_in_spaces from core.matter_options), false) as ok",
          )
        ).rows[0]?.ok ?? false,
    }),
  ),
  tables,
  outlook: createOutlook(pool, {
    documents,
    threads: threadService,
    vaults: vaultService,
    eml: Boolean(process.env.DOCPROC_URL),
  }),
  allowedIps,
  // The socket address, or the client behind a proxy the deployer listed in
  // LEGALLABS_TRUSTED_PROXIES (comma-separated addresses or CIDR blocks of the ingress).
  clientIp: createClientIp(
    trustedProxiesFromEnv(process.env),
    (c) => getConnInfo(c).remote.address ?? null,
  ),
  ...(existsSync(webRoot) ? { webRoot } : {}),
  addin: {
    language: createLanguage(gateway),
    recordSignIn: createSignInAudit(pool),
    countUse: createAddinUsage(pool),
    ...(existsSync(addinRoot) ? { root: addinRoot } : {}),
    ...(existsSync(outlookRoot) ? { outlookRoot } : {}),
  },
});

serve({
  fetch: app.fetch,
  hostname: process.env.HOST ?? "127.0.0.1",
  port: Number(process.env.PORT ?? 8787),
});

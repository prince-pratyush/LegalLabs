import type { RunSignal, RunSummary } from "@legallabs/contracts";
import type { RunEngine, RunRef } from "@legallabs/runs";
import { HTTPException } from "hono/http-exception";
import type pg from "pg";
import { type Client, type Principal, uaHash } from "../auth/auth.js";
import { track, trackUsage } from "../command-center/record.js";
import { asApp } from "../db.js";
import { matterRequired } from "../matters/required.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_MAX_TOKENS = 5_000_000;

export interface StartRun {
  kind: RunRef["kind"];
  /** The agent or workflow being run. */
  subject_id: string;
  agent_version_id?: string;
  workflow_version_id?: string;
  title: string;
  /** What the person typed or filled in; stored as the thread's first message. */
  inputs?: string;
  /** A workflow's filled intake form, by input label; the run reads it back at each step. */
  run_inputs?: Record<string, unknown>;
  thread_id?: string;
  matter_id?: string;
  space_id?: string;
  task_id?: string;
  path: "page" | "mention" | "word" | "task" | "schedule";
  interactive?: boolean;
  test_mode?: boolean;
  max_cost_usd?: number | null;
  max_tokens?: number;
}

/** The workspace asks for a matter and the new run has none. */
export class MatterRequiredError extends HTTPException {
  constructor() {
    const message = "Choose a matter before running this.";
    super(400, {
      message,
      res: Response.json({ code: "MATTER_REQUIRED", message }, { status: 400 }),
    });
  }
}

/** A run into a thread takes that thread's matter; naming another would cross a wall. */
export class MixedMattersError extends HTTPException {
  constructor() {
    const message = "That thread belongs to a different matter.";
    super(400, {
      message,
      res: Response.json({ code: "MIXED_MATTERS", message }, { status: 400 }),
    });
  }
}

export interface StepSummary {
  id: string;
  ordinal: number;
  parent_step_id: string | null;
  kind: string;
  block_id: string | null;
  label: string | null;
  status: string;
  model: string | null;
  routing_class: string | null;
  usage: unknown;
  cost_usd: number;
  started_at: string;
  finished_at: string | null;
  summary: string | null;
  error: unknown;
}

export type SignalResult = "ok" | "NOT_FOUND" | "FORBIDDEN" | "FINISHED";

export interface RunFilter {
  kind?: "agent" | "workflow" | "agent_builder" | undefined;
  subject_id?: string | undefined;
  status?: string | undefined;
  /** Test runs stay out of lists unless asked for. */
  test_mode?: boolean | undefined;
  limit?: number | undefined;
}

export interface AgentRuns {
  /** Makes the thread, its first message and the run, then hands the run to the engine. */
  start(principal: Principal, request: StartRun): Promise<{ run_id: string; thread_id: string }>;
  list(principal: Principal, filter?: RunFilter): Promise<RunSummary[]>;
  get(principal: Principal, runId: string): Promise<RunSummary | null>;
  steps(principal: Principal, runId: string): Promise<StepSummary[] | null>;
  /** The full step, with its input and output, for the person who started the run only. */
  step(
    principal: Principal,
    runId: string,
    stepId: string,
  ): Promise<(StepSummary & { input?: unknown; output?: unknown }) | null>;
  signal(
    principal: Principal,
    runId: string,
    signal: RunSignal,
    client: Client,
  ): Promise<SignalResult>;
}

export interface AgentRunsOptions {
  engine: RunEngine;
  /** What an agent or assistant run may spend unless the caller says otherwise. */
  maxCostUsd?: number;
  /**
   * Whether someone other than the run's owner may signal it: Full access on the agent, or
   * being admin of the run's Space. Supplied by the agents module; owner only until then.
   */
  mayControl?: (
    principal: Principal,
    run: { id: string; subject_id: string; space_id: string | null },
  ) => Promise<boolean>;
}

const SUMMARY_COLUMNS = `id, kind, subject_id, status, owner_id, created_at, finished_at,
  cost_usd::float8 as cost_usd, test_mode, task_id, thread_id, error_code`;

type SummaryRow = {
  id: string;
  kind: RunSummary["kind"];
  subject_id: string;
  status: string;
  owner_id: string;
  created_at: Date;
  finished_at: Date | null;
  cost_usd: number;
  test_mode: boolean;
  task_id: string | null;
  thread_id: string | null;
  error_code: string | null;
};

const toSummary = (r: SummaryRow): RunSummary => ({
  id: r.id,
  kind: r.kind,
  subject_id: r.subject_id,
  status: r.status,
  started_by: r.owner_id,
  started_at: r.created_at.toISOString(),
  finished_at: r.finished_at?.toISOString() ?? null,
  cost_usd: r.cost_usd,
  test_mode: r.test_mode,
  task_id: r.task_id,
  thread_id: r.thread_id,
  error_code: r.error_code,
});

type StepRow = {
  id: string;
  ordinal: number;
  parent_step_id: string | null;
  kind: string;
  block_id: string | null;
  label: string | null;
  status: string;
  model: string | null;
  routing_class: string | null;
  usage: unknown;
  cost_usd: number;
  started_at: Date;
  finished_at: Date | null;
  output: { summary?: string; message_id?: string };
  error: unknown;
  input: unknown;
};

const STEP_COLUMNS = `id, ordinal, parent_step_id, kind, block_id, label, status, model,
  routing_class, usage, coalesce(cost_usd, 0)::float8 as cost_usd, started_at, finished_at,
  output, error, input`;

const toStep = (r: StepRow): StepSummary => ({
  id: r.id,
  ordinal: r.ordinal,
  parent_step_id: r.parent_step_id,
  kind: r.kind,
  block_id: r.block_id,
  label: r.label,
  status: r.status,
  model: r.model,
  routing_class: r.routing_class,
  usage: r.usage,
  cost_usd: r.cost_usd,
  started_at: r.started_at.toISOString(),
  finished_at: r.finished_at?.toISOString() ?? null,
  summary: typeof r.output?.summary === "string" ? r.output.summary : null,
  error: r.error,
});

/** What someone else sees of a step: the one that wrote the answer doesn't quote it to them. */
const forOthers = (r: StepRow): StepSummary => ({
  ...toStep(r),
  ...(r.output?.message_id ? { summary: "Wrote the answer." } : {}),
});

/** One agent, workflow or Space task run started, as Command Center counts it. */
async function countRun(db: pg.PoolClient, req: StartRun, runId: string) {
  // What the saved agent reads, by kind; names and references stay behind.
  const { rows } = req.agent_version_id
    ? await db.query<{ kinds: string[]; files: number }>(
        `select array(select distinct s ->> 'kind' from jsonb_array_elements(sources) s) kinds,
                jsonb_array_length(attachments) files
           from work.agent_version where id = $1`,
        [req.agent_version_id],
      )
    : { rows: [] };
  const version = rows[0];
  await trackUsage(db, {
    surface: "agents",
    action:
      req.path === "schedule"
        ? "agent.schedule_fire"
        : req.space_id
          ? "space.agent_run"
          : `${req.kind}.run`,
    actionClass: "query",
    counter: "agent_runs",
    subsurface: req.space_id ? "spaces" : req.kind,
    objectType: "run",
    objectId: runId,
    ...(req.matter_id ? { matterRef: req.matter_id } : {}),
    sourceKinds: [...(version?.kinds ?? []), ...(version?.files ? ["file"] : [])],
    documentCount: version?.files ?? 0,
  });
}

export function createAgentRuns(pool: pg.Pool, options: AgentRunsOptions): AgentRuns {
  const { engine } = options;

  return {
    async start(principal, req) {
      const interactive = req.interactive ?? true;
      const ref = await asApp(pool, principal, async (db) => {
        let threadId = req.thread_id;
        let matterId = req.matter_id ?? null;
        if (threadId) {
          const { rows } = await db.query<{ matter_id: string | null }>(
            "select matter_id from work.thread where id = $1",
            [threadId],
          );
          const thread = rows[0];
          if (thread) {
            if (matterId && matterId !== thread.matter_id) throw new MixedMattersError();
            matterId = thread.matter_id;
          }
        }
        if (!threadId) {
          // Every way of starting a run comes through here, so none can leave the matter out.
          if (!req.matter_id && (await matterRequired(db))) throw new MatterRequiredError();
          const { rows } = await db.query<{ id: string }>(
            `insert into work.thread (workspace_id, owner_id, matter_id, title)
             values ($1, $2, $3, $4) returning id`,
            [
              principal.workspaceId,
              principal.userId,
              req.matter_id ?? null,
              req.title.slice(0, 200),
            ],
          );
          threadId = rows[0]?.id as string;
        }
        const { rows: msg } = await db.query<{ id: string }>(
          `insert into work.message (workspace_id, thread_id, role, content)
           values ($1, $2, 'user', $3) returning id`,
          [principal.workspaceId, threadId, req.inputs?.trim() || `Run ${req.title}`],
        );
        const { rows } = await db.query<{ id: string }>(
          `insert into work.run (workspace_id, thread_id, owner_id, kind, status, question_id,
                                 subject_id, agent_version_id, workflow_version_id, task_id,
                                 space_id, matter_id, test_mode, interactive, path, inputs)
           values ($1, $2, $3, $4, 'planned', $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
           returning id`,
          [
            principal.workspaceId,
            threadId,
            principal.userId,
            req.kind,
            msg[0]?.id,
            req.subject_id,
            req.agent_version_id ?? null,
            req.workflow_version_id ?? null,
            req.task_id ?? null,
            req.space_id ?? null,
            matterId,
            req.test_mode ?? false,
            interactive,
            req.path,
            req.run_inputs ? JSON.stringify(req.run_inputs) : null,
          ],
        );
        const runId = rows[0]?.id as string;
        await db.query("update work.run set engine_id = $2 where id = $1", [runId, `run:${runId}`]);
        return {
          ref: {
            runId,
            workspaceId: principal.workspaceId,
            userId: principal.userId,
            kind: req.kind,
            interactive,
            budget: {
              max_cost_usd:
                req.max_cost_usd ?? (req.kind === "workflow" ? null : (options.maxCostUsd ?? null)),
              max_tokens: req.max_tokens ?? DEFAULT_MAX_TOKENS,
            },
          } satisfies RunRef,
          threadId,
        };
      });
      try {
        await engine.start(ref.ref);
      } catch (err) {
        // Never leave a planned run that nothing will pick up.
        await asApp(pool, principal, (db) =>
          db.query(
            "update work.run set status = 'failed', error_code = 'ENGINE_UNAVAILABLE', finished_at = now() where id = $1",
            [ref.ref.runId],
          ),
        );
        throw err;
      }
      // Once the engine has it, so a run that never started isn't counted. Retries and resumes
      // happen inside the engine and never come back through here.
      if (!req.test_mode && req.kind !== "agent_builder") {
        await track(pool, principal, (db) => countRun(db, req, ref.ref.runId));
      }
      return { run_id: ref.ref.runId, thread_id: ref.threadId };
    },

    list(principal, filter = {}) {
      return asApp(pool, principal, async (db) => {
        const { rows } = await db.query<SummaryRow>(
          `select ${SUMMARY_COLUMNS} from work.run
            where kind in ('agent', 'workflow', 'agent_builder')
              and ($1::text is null or kind = $1)
              and ($2::uuid is null or subject_id = $2)
              and ($3::text is null or status = $3)
              and ($4::boolean or not test_mode)
            order by created_at desc, id desc limit $5`,
          [
            filter.kind ?? null,
            filter.subject_id ?? null,
            filter.status ?? null,
            filter.test_mode ?? false,
            Math.min(filter.limit ?? 50, 200),
          ],
        );
        return rows.map(toSummary);
      });
    },

    async get(principal, runId) {
      if (!UUID.test(runId)) return null;
      return asApp(pool, principal, async (db) => {
        const { rows } = await db.query<SummaryRow>(
          `select ${SUMMARY_COLUMNS} from work.run
            where id = $1 and kind in ('agent', 'workflow', 'agent_builder', 'assistant')`,
          [runId],
        );
        return rows[0] ? toSummary(rows[0]) : null;
      });
    },

    async steps(principal, runId) {
      if (!UUID.test(runId)) return null;
      return asApp(pool, principal, async (db) => {
        const { rows: run } = await db.query<{ owner_id: string }>(
          "select owner_id from work.run where id = $1",
          [runId],
        );
        if (run.length === 0) return null;
        const { rows } = await db.query<StepRow>(
          `select ${STEP_COLUMNS} from work.run_step where run_id = $1 order by ordinal`,
          [runId],
        );
        return rows.map(run[0]?.owner_id === principal.userId ? toStep : forOthers);
      });
    },

    async step(principal, runId, stepId) {
      if (!UUID.test(runId) || !UUID.test(stepId)) return null;
      return asApp(pool, principal, async (db) => {
        const { rows } = await db.query<StepRow & { owner_id: string }>(
          `select s.id, s.ordinal, s.parent_step_id, s.kind, s.block_id, s.label, s.status,
                  s.model, s.routing_class, s.usage, coalesce(s.cost_usd, 0)::float8 as cost_usd,
                  s.started_at, s.finished_at, s.output, s.error, s.input, r.owner_id
             from work.run_step s join work.run r on r.id = s.run_id
            where s.run_id = $1 and s.id = $2`,
          [runId, stepId],
        );
        const row = rows[0];
        if (!row) return null;
        // Prompt and answer detail is the runner's; everyone else sees the summary.
        return row.owner_id === principal.userId
          ? { ...toStep(row), input: row.input, output: row.output }
          : forOthers(row);
      });
    },

    async signal(principal, runId, signal, client) {
      if (!UUID.test(runId)) return "NOT_FOUND";
      const run = await asApp(pool, principal, async (db) => {
        const { rows } = await db.query<{
          id: string;
          owner_id: string;
          status: string;
          subject_id: string;
          space_id: string | null;
        }>(
          `select id, owner_id, status, subject_id, space_id from work.run
            where id = $1 and kind in ('agent', 'workflow', 'agent_builder', 'assistant')`,
          [runId],
        );
        return rows[0] ?? null;
      });
      if (!run) return "NOT_FOUND";
      const allowed =
        run.owner_id === principal.userId ||
        ((await options.mayControl?.(principal, run)) ?? false);
      if (!allowed) return "FORBIDDEN";
      if (["done", "failed", "cancelled"].includes(run.status)) return "FINISHED";
      // A tool call is approved only by the person whose run it is, since it goes out as them,
      // and only once it has been put to them: an answer sent while the connector is still being
      // checked would wait in the queue and approve a call nobody has seen.
      if (signal.name === "answer_question") {
        const step = await asApp(pool, principal, async (db) => {
          const { rows } = await db.query<{
            kind: string;
            status: string;
            awaiting: string | null;
          }>(
            `select kind, status, output ->> 'awaiting' as awaiting from work.run_step
              where run_id = $1 and id::text = $2`,
            [runId, signal.step_id],
          );
          return rows[0] ?? null;
        });
        const unasked = step?.kind === "tool" && step.status === "running";
        // A step that can't be read can't be shown to be an ordinary question.
        const approval = !step || step.kind === "tool" || step.awaiting === "tool_approval";
        if (unasked || (approval && run.owner_id !== principal.userId)) return "FORBIDDEN";
      }
      // The engine first, so a step that stops on the flag finds the signal already waiting.
      await engine.signal(runId, signal);
      if (signal.name === "cancel") {
        await asApp(pool, principal, (db) =>
          db.query("update work.run set cancel_requested_at = now() where id = $1", [runId]),
        );
      }
      await asApp(pool, principal, (db) =>
        db.query("select admin.append_audit_event($1, 'user', $2, 'run', $3, $4, $5, $6)", [
          "run.signal",
          principal.userId,
          runId,
          JSON.stringify({ name: signal.name }),
          client.ip,
          uaHash(client),
        ]),
      );
      return "ok";
    },
  };
}

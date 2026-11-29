import type {
  InputBlock,
  WorkflowDetail,
  WorkflowPart,
  WorkflowSummary,
} from "@legallabs/contracts";
import { Button, LibraryList, LibraryListSkeleton } from "@legallabs/ui";
import { ArrowLeft, Workflow } from "lucide-react";
import { useEffect, useState } from "react";
import { RunView } from "../agents/RunView.js";
import { libraryHash } from "../library/route.js";
import { matterApi } from "../matters/api.js";
import { MatterPicker } from "../matters/MatterPicker.js";
import { formatDate, messageOf } from "../vaults/shared.js";
import { workflowApi } from "./api.js";
import { type Answers, complete, filled, IntakeForm } from "./IntakeForm.js";

const PARTS: Record<WorkflowPart, string> = {
  drafting: "drafting",
  review_tables: "review tables",
};

/** Why a run here would stop part way, in plain words. */
const cannotFinish = (parts: readonly WorkflowPart[]) =>
  `This workflow needs ${parts.map((p) => PARTS[p]).join(" and ")}, which ${
    parts.length > 1 ? "aren't" : "isn't"
  } connected on this install, so it can't finish here.`;

const go = (workflowId?: string, runId?: string) => {
  window.location.hash = libraryHash("workflows", workflowId, runId);
};

/** The Library's workflows: the list, one workflow's intake form, or a run of it. */
export function WorkflowsTab({
  workflowId,
  runId,
  onEmpty,
}: {
  workflowId?: string | undefined;
  runId?: string | undefined;
  onEmpty: () => void;
}) {
  if (!workflowId) return <WorkflowList onEmpty={onEmpty} />;
  return (
    <div className="grid max-w-3xl content-start gap-4 py-3">
      <Button variant="quiet" size="sm" className="justify-self-start" onClick={() => go()}>
        <ArrowLeft aria-hidden />
        All workflows
      </Button>
      {runId ? <RunView runId={runId} /> : <StartWorkflow key={workflowId} id={workflowId} />}
    </div>
  );
}

function WorkflowList({ onEmpty }: { onEmpty: () => void }) {
  const [workflows, setWorkflows] = useState<WorkflowSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    workflowApi.list().then(setWorkflows, (err) => setError(messageOf(err)));
  }, []);

  if (error) {
    return (
      <p role="alert" className="py-3 text-destructive">
        {error}
      </p>
    );
  }
  if (!workflows) return <LibraryListSkeleton />;
  return (
    <LibraryList
      label="Workflows"
      entries={workflows.map((w) => ({
        id: w.id,
        name: w.title,
        description: w.description,
        meta: `${w.catalogue ? (w.category ?? "Pre-built") : "Your workspace"} · updated ${formatDate(w.updated_at)}`,
        badges: [
          ...(w.catalogue ? ["Catalogue"] : []),
          ...(w.status === "draft" ? ["Not published"] : []),
          ...(w.unconnected.length ? ["Can't finish here"] : []),
        ],
        actions: [{ label: "Open", primary: true, onClick: () => go(w.id) }],
      }))}
      empty={{
        icon: Workflow,
        title: "No workflows yet",
        description: "Workflows you own or that are shared with you show here.",
        action: { label: "Go to prompts", onClick: onEmpty },
      }}
    />
  );
}

function StartWorkflow({ id }: { id: string }) {
  const [workflow, setWorkflow] = useState<WorkflowDetail | null>(null);
  const [inputs, setInputs] = useState<InputBlock[] | null>(null);
  const [answers, setAnswers] = useState<Answers>({});
  const [matterId, setMatterId] = useState<string | null>(null);
  const [matterRequired, setMatterRequired] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    const failed = (err: unknown) => live && setError(messageOf(err));
    matterApi.options().then(
      (o) => live && setMatterRequired(o.require_for_queries),
      // Unknown is treated as not asked for; the picker still offers matters.
      () => live && setMatterRequired(false),
    );
    workflowApi.get(id).then((w) => {
      if (!live) return;
      setWorkflow(w);
      if (!w.live_version_id || w.unconnected.length) return;
      workflowApi.intake(id).then((form) => {
        if (!live) return;
        setInputs(form.inputs);
        setAnswers(defaultsOf(form.inputs));
      }, failed);
    }, failed);
    return () => {
      live = false;
    };
  }, [id]);

  if (!workflow) {
    return error ? (
      <p role="alert" className="text-destructive">
        {error}
      </p>
    ) : (
      <LibraryListSkeleton />
    );
  }

  const blocked = !workflow.live_version_id
    ? "This workflow has no published version to run yet."
    : workflow.unconnected.length
      ? cannotFinish(workflow.unconnected)
      : null;
  const ready =
    !blocked &&
    inputs !== null &&
    complete(inputs, answers) &&
    matterRequired !== null &&
    (!matterRequired || matterId !== null);

  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      const run = await workflowApi.run(id, {
        inputs: filled(answers),
        ...(matterId ? { matter_id: matterId } : {}),
      });
      go(id, run.run_id);
    } catch (err) {
      setError(messageOf(err));
      setBusy(false);
    }
  };

  return (
    <form
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (ready) void start();
      }}
    >
      <div className="grid gap-1">
        <h2 className="text-section font-semibold">{workflow.title}</h2>
        {workflow.description && <p className="text-dense text-fg-muted">{workflow.description}</p>}
      </div>
      {blocked ? (
        <p role="status">{blocked}</p>
      ) : (
        <>
          {inputs && (
            <IntakeForm
              inputs={inputs}
              answers={answers}
              onChange={(label, value) => setAnswers((a) => ({ ...a, [label]: value }))}
            />
          )}
          <MatterPicker
            value={matterId}
            required={matterRequired === true}
            onChange={(m) => setMatterId(m?.id ?? null)}
          />
        </>
      )}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      <Button type="submit" className="justify-self-start" disabled={!ready || busy}>
        {busy ? "Starting…" : "Run workflow"}
      </Button>
    </form>
  );
}

/** What the workflow already fills in, shown so it can be changed. */
function defaultsOf(inputs: readonly InputBlock[]): Answers {
  const answers: Answers = {};
  for (const b of inputs) {
    if (b.type === "user_input.text" && b.default_text !== undefined) {
      answers[b.label] = b.default_text;
    } else if (b.type === "user_input.select" && b.default_option_ids?.length) {
      answers[b.label] = b.multiple ? b.default_option_ids : (b.default_option_ids[0] ?? "");
    }
  }
  return answers;
}

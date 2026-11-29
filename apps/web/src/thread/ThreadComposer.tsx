import type { FileFormat, SourceSelection } from "@legallabs/contracts";
import { type Attachment, Composer, type Mentionable, type ModelOption } from "@legallabs/ui";
import { useEffect, useMemo, useState } from "react";
import { AgentNudge } from "../agents/nudge.js";
import {
  type AskInput,
  api,
  type DocumentSummary,
  messageOf,
  type ScopeOptions,
  type Thread,
} from "../api.js";
import { PromptPicker } from "../library/PromptPicker.js";
import { takeComposerPrefill, takeComposerVault } from "../library/prefill.js";
import { matterApi } from "../matters/api.js";
import { MatterPicker } from "../matters/MatterPicker.js";
import { useMatterRequired } from "../matters/required.js";
import { documentStatus } from "../text.js";
import { toBlocks } from "./compose.js";

const AUTO = "auto";
const POLL_MS = 2000;

const reading = (d: DocumentSummary) => d.status === "queued" || d.status === "parsing";

type FileStatus = NonNullable<Attachment["status"]>;

const chipStatus = (d: DocumentSummary): FileStatus =>
  reading(d) ? "processing" : d.status === "failed" ? "failed" : "ready";

/** The composer's scope, uploads and model, kept apart from the conversation. */
export function ThreadComposer({
  thread,
  options,
  streaming,
  blockedReason,
  onSend,
  onStop,
  onMatter,
}: {
  thread: Thread | null;
  options: ScopeOptions | null;
  streaming: boolean;
  /** Set while the thread waits on the person, e.g. a plan to approve. */
  blockedReason?: string;
  /** Resolves true once the question was accepted, so the draft can be cleared. */
  onSend: (input: AskInput) => Promise<boolean>;
  onStop: () => void;
  /** Told which matter a new thread will be in, as it changes what can be searched. */
  onMatter?: (matterId: string | null) => void;
}) {
  // A prompt sent from the Library arrives in a new thread once, ready to edit and send.
  const [draft, setDraft] = useState(() => (thread ? "" : (takeComposerPrefill() ?? "")));
  const [mentions, setMentions] = useState<Mentionable[]>([]);
  const [uploads, setUploads] = useState<DocumentSummary[]>([]);
  const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set());
  // A vault sent from its page, which is only picked once the thread is in its matter.
  const [handoff] = useState(() => (thread ? null : takeComposerVault()));
  const [vaultIds, setVaultIds] = useState<string[]>(
    thread?.vault_ids ?? (handoff && !handoff.matterId ? [handoff.vaultId] : []),
  );
  const [sources, setSources] = useState<SourceSelection[]>(thread?.sources ?? []);
  const [model, setModel] = useState(AUTO);
  const [deep, setDeep] = useState(false);
  const [format, setFormat] = useState("");
  const [planning, setPlanning] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // An existing thread keeps its matter; only a new one can choose.
  const [matter, setMatter] = useState<{ id: string; label: string } | null>(null);
  const [picking, setPicking] = useState(false);
  const required = useMatterRequired() && !thread;
  const matterId = thread ? thread.matter_id : (matter?.id ?? null);

  useEffect(() => {
    if (!handoff?.matterId) return;
    const unusable = "This vault's matter isn't one you can work in, so it can't be asked about.";
    let live = true;
    matterApi.list({ picker: true }).then(
      (matters) => {
        if (!live) return;
        const found = matters.find((m) => m.id === handoff.matterId);
        if (!found) {
          setNotice(unusable);
        } else if (!found.acknowledged) {
          // Its notice is read and acknowledged in the picker, never skipped.
          setPicking(true);
          setNotice(`Choose ${found.display} above to ask about this vault.`);
        } else {
          setMatter({ id: found.id, label: found.display });
          setVaultIds([handoff.vaultId]);
          onMatter?.(found.id);
        }
      },
      () => live && setNotice(unusable),
    );
    return () => {
      live = false;
    };
  }, [handoff, onMatter]);

  // Files are read in the background, so their chips are refreshed until each settles.
  const pending = uploads.filter(reading).map((d) => d.id);
  const pendingKey = pending.join(",");
  useEffect(() => {
    if (!pendingKey) return;
    const timer = setInterval(() => {
      Promise.all(pendingKey.split(",").map((id) => api.document(id))).then(
        (fresh) =>
          setUploads((current) => current.map((d) => fresh.find((f) => f.id === d.id) ?? d)),
        () => undefined,
      );
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [pendingKey]);

  // A file that couldn't be read says why, rather than just turning red.
  const failures = uploads
    .filter((d) => d.status === "failed" && !removed.has(d.id))
    .map((d) => `${d.name}: ${documentStatus(d)}`);

  const files = useMemo(() => {
    const fromThread = (thread?.documents ?? []).map((d) => ({
      id: d.id,
      label: d.name,
      status: "ready" as FileStatus,
    }));
    const added = uploads.map((d) => ({ id: d.id, label: d.name, status: chipStatus(d) }));
    const seen = new Set(fromThread.map((d) => d.id));
    return [...fromThread, ...added.filter((d) => !seen.has(d.id))].filter(
      (d) => !removed.has(d.id),
    );
  }, [thread, uploads, removed]);

  const vaultName = (id: string) => options?.vaults.find((v) => v.id === id)?.name ?? "Vault";
  const sourceName = (id: string) => options?.sources.find((s) => s.id === id)?.name ?? "Source";

  // What a picked source sends elsewhere, said while it is picked.
  const notices = sources.flatMap(
    (s) => options?.sources.find((o) => o.id === s.source_id)?.notice ?? [],
  );

  const attachments: Attachment[] = [
    ...files.map((f) => ({ ...f, kind: "file" as const })),
    ...vaultIds.map((id) => ({ id, label: vaultName(id), kind: "vault" as const })),
    ...sources.map((s) => ({
      id: s.source_id,
      label: sourceName(s.source_id),
      kind: "source" as const,
    })),
  ];

  const mentionables: Mentionable[] = [
    ...files
      .filter((f) => f.status === "ready")
      .map((f) => ({ type: "document" as const, id: f.id, label: f.label })),
    ...(options?.vaults ?? []).map((v) => ({ type: "vault" as const, id: v.id, label: v.name })),
    // A source with something to say first is picked, not mentioned, so its note is seen.
    ...(options?.sources ?? [])
      .filter((s) => !s.notice)
      .map((s) => ({ type: "source" as const, id: s.id, label: s.name })),
  ];

  const models: ModelOption[] = [
    { id: AUTO, label: "Auto", hint: "Best for the question" },
    ...(options?.models ?? []).map((m) => ({
      id: m.id,
      label: m.id,
      ...(m.free ? { hint: "Free" } : {}),
    })),
  ];

  const ready = files.filter((f) => f.status === "ready").map((f) => f.id);
  const content = toBlocks(draft, mentions);
  const mentioned = typeof content !== "string";
  const disabledReason = blockedReason
    ? blockedReason
    : required && !matter
      ? "Choose a matter to ask in."
      : files.some((f) => f.status === "processing")
        ? "Wait until your files have been read."
        : ready.length + vaultIds.length + sources.length === 0 && !mentioned
          ? "Attach a file, a vault or a source to ask about."
          : undefined;

  const attach = async (chosen: File[]) => {
    setNotice(null);
    for (const file of chosen) {
      try {
        const added = await api.upload(file, matterId);
        setUploads((current) => [...current, added]);
      } catch (err) {
        setNotice(`${file.name}: ${messageOf(err)}`);
      }
    }
  };

  // A thread's files and vaults share its matter, so what was picked for another goes.
  const chooseMatter = (id: string | null, label: string) => {
    if (id === matterId) return;
    // The vault the thread was started from comes back with its own matter.
    const back = handoff?.matterId && id === handoff.matterId ? [handoff.vaultId] : [];
    if (uploads.length || vaultIds.length) {
      setNotice("The files and vaults picked before were removed: they may be in another matter.");
    } else if (back.length) {
      setNotice(null);
    }
    setUploads([]);
    setMentions([]);
    setVaultIds(back);
    setSources([]);
    setMatter(id ? { id, label } : null);
    onMatter?.(id);
  };

  const remove = (attachment: Attachment) => {
    if (attachment.kind === "file") setRemoved((set) => new Set([...set, attachment.id]));
    if (attachment.kind === "vault") setVaultIds((ids) => ids.filter((id) => id !== attachment.id));
    if (attachment.kind === "source") {
      setSources((list) => list.filter((s) => s.source_id !== attachment.id));
    }
  };

  const send = async () => {
    const input: AskInput = {
      content,
      scope: { document_ids: ready, vault_ids: vaultIds, sources },
      ...(!thread && matter ? { matter_id: matter.id } : {}),
      ...(model !== AUTO ? { model } : {}),
      // A file is made in one pass, so it never goes with a deep analysis.
      ...(format ? { output_format: format as FileFormat } : deep ? { deep_analysis: true } : {}),
      ...(planning ? { plan_mode: true } : {}),
    };
    if (await onSend(input)) {
      setDraft("");
      setMentions([]);
    }
  };

  return (
    <div className="grid gap-1">
      <AgentNudge text={draft} threadKey={thread?.id ?? "new"} />
      {!thread && (required || picking) && (
        <MatterPicker
          value={matter?.id ?? null}
          required={required}
          empty="There are no matters you can work in."
          onChange={(m) => chooseMatter(m?.id ?? null, m?.display ?? "")}
        />
      )}
      <Composer
        value={draft}
        onChange={setDraft}
        onSend={send}
        onStop={onStop}
        streaming={streaming}
        {...(disabledReason ? { disabledReason } : {})}
        workIn={
          thread?.matter_id
            ? { label: "This thread's matter" }
            : matter
              ? { label: matter.label }
              : null
        }
        onWorkIn={() => {
          if (thread) setNotice("A thread keeps its matter. Start a new thread to change it.");
          else setPicking((open) => !open);
        }}
        attachments={attachments}
        onRemove={remove}
        onAttachFiles={attach}
        vaults={(options?.vaults ?? []).map((v) => ({
          id: v.id,
          name: v.name,
          fileCount: v.file_count,
        }))}
        selectedVaultIds={vaultIds}
        onToggleVault={(id) =>
          setVaultIds((ids) => (ids.includes(id) ? ids.filter((v) => v !== id) : [...ids, id]))
        }
        sources={(options?.sources ?? []).map((s) => ({
          id: s.id,
          name: s.name,
          ...(s.jurisdiction ? { jurisdiction: s.jurisdiction } : {}),
        }))}
        selectedSourceIds={sources.map((s) => s.source_id)}
        onToggleSource={(id) =>
          setSources((list) =>
            list.some((s) => s.source_id === id)
              ? list.filter((s) => s.source_id !== id)
              : [...list, { source_id: id }],
          )
        }
        models={models}
        model={model}
        onModel={setModel}
        deepAnalysis={deep}
        onDeepAnalysis={setDeep}
        planMode={planning}
        onPlanMode={setPlanning}
        fileFormat={format}
        onFileFormat={setFormat}
        mentionables={mentionables}
        onMention={(item) =>
          setMentions((list) => [...list.filter((m) => m.label !== item.label), item])
        }
      />
      {notices.map((line) => (
        <p key={line} role="note" className="px-1 text-caption text-fg">
          {line}
          {deep ? " Deep analysis does not search the web." : ""}
        </p>
      ))}
      <div className="flex justify-end">
        <PromptPicker onPick={setDraft} />
      </div>
      {failures.map((line) => (
        <p key={line} role="status" className="px-1 text-caption text-destructive">
          {line}
        </p>
      ))}
      {notice && (
        <p role="status" className="px-1 text-caption text-fg-muted">
          {notice}
        </p>
      )}
    </div>
  );
}

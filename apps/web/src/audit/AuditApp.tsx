import { type AdminAuditEvent, auditActions } from "@legallabs/contracts";
import { Button, Field, Input, NativeSelect } from "@legallabs/ui";
import { type FormEvent, useState } from "react";
import { AdminShell } from "../admin/AdminShell.js";
import { messageOf, Panel, useLoad, when } from "../admin/load.js";
import { download } from "../download.js";
import { type AuditFilters, auditApi, NO_FILTERS } from "./api.js";

const ACTIONS = [...new Set(auditActions)].sort();

function Filters({
  value,
  onChange,
  onApply,
}: {
  value: AuditFilters;
  onChange: (next: AuditFilters) => void;
  onApply: () => void;
}) {
  const set = (key: keyof AuditFilters) => (e: { target: { value: string } }) =>
    onChange({ ...value, [key]: e.target.value });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onApply();
  };
  const text = (key: "actorId" | "objectType" | "objectId", label: string) => (
    <Field label={label}>{(p) => <Input {...p} value={value[key]} onChange={set(key)} />}</Field>
  );
  return (
    <form onSubmit={submit} className="grid max-w-4xl gap-3 sm:grid-cols-3">
      <Field label="Action">
        {(p) => (
          <NativeSelect {...p} value={value.action} onChange={set("action")}>
            <option value="">Any action</option>
            {ACTIONS.map((a) => (
              <option key={a} value={a}>
                {a}
              </option>
            ))}
          </NativeSelect>
        )}
      </Field>
      {text("actorId", "Actor ID")}
      {text("objectType", "Object type")}
      {text("objectId", "Object ID")}
      <Field label="From" hint="At most 7 days; left empty, the last 7.">
        {(p) => <Input {...p} type="date" value={value.from} onChange={set("from")} />}
      </Field>
      <Field label="To">
        {(p) => <Input {...p} type="date" value={value.to} onChange={set("to")} />}
      </Field>
      <Button type="submit" variant="secondary" className="justify-self-start">
        Apply filters
      </Button>
    </form>
  );
}

function Events({ events, onActor }: { events: AdminAuditEvent[]; onActor: (id: string) => void }) {
  if (events.length === 0) return <p className="text-fg-muted">No events match.</p>;
  return (
    <div className="overflow-x-auto">
      <table aria-label="Audit events" className="w-full border-collapse text-dense">
        <thead>
          <tr className="text-left text-fg-muted">
            {["When", "Who", "Action", "Object", "Details", "IP"].map((h) => (
              <th key={h} scope="col" className="border-b border-border py-1 pr-3 font-medium">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {events.map((e) => (
            <tr key={e.seq} className="border-b border-border align-top">
              <td className="py-1 pr-3 whitespace-nowrap">{when(e.at)}</td>
              <td className="py-1 pr-3 break-all">
                {e.actor_id ? (
                  <button
                    type="button"
                    className="text-left underline-offset-2 hover:underline"
                    title={`Show only this actor (${e.actor_id})`}
                    onClick={() => onActor(e.actor_id as string)}
                  >
                    {e.actor_email ?? e.actor_id}
                  </button>
                ) : (
                  "System"
                )}
                {e.actor_type === "service" && " (service account)"}
                {e.actor_type === "agent" && " (agent)"}
              </td>
              <td className="py-1 pr-3">{e.action}</td>
              <td className="py-1 pr-3 break-all">
                {e.object_type}
                {e.object_id && <span className="block text-fg-muted">{e.object_id}</span>}
              </td>
              <td className="py-1 pr-3 break-all">
                {Object.keys(e.details).length > 0 && JSON.stringify(e.details)}
              </td>
              <td className="py-1">{e.ip}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The newest events matching the filters, and older ones as asked for. */
function Log({ filters, onActor }: { filters: AuditFilters; onActor: (id: string) => void }) {
  const state = useLoad(() => auditApi.events(filters), []);
  const [older, setOlder] = useState<{ events: AdminAuditEvent[]; cursor: string | null } | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const more = async (cursor: string) => {
    setBusy(true);
    setError(null);
    try {
      const next = await auditApi.events(filters, cursor);
      setOlder((current) => ({
        events: [...(current?.events ?? []), ...next.events],
        cursor: next.next_cursor,
      }));
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel state={state}>
      {(first) => {
        const cursor = older ? older.cursor : first.next_cursor;
        return (
          <div className="grid gap-3">
            <Events events={[...first.events, ...(older?.events ?? [])]} onActor={onActor} />
            {error && (
              <p role="alert" className="text-destructive">
                {error}
              </p>
            )}
            {cursor && (
              <Button
                variant="secondary"
                size="sm"
                className="justify-self-start"
                disabled={busy}
                onClick={() => more(cursor)}
              >
                Load older events
              </Button>
            )}
          </div>
        );
      }}
    </Panel>
  );
}

/** Admin: who did what in the workspace, and the same as a CSV file. */
export function AuditApp({ onLeave }: { onLeave: () => void }) {
  const [draft, setDraft] = useState(NO_FILTERS);
  // Each apply is its own turn, so asking again reads the log afresh.
  const [applied, setApplied] = useState({ filters: NO_FILTERS, turn: 0 });
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const apply = (filters: AuditFilters) => {
    setDraft(filters);
    setError(null);
    setApplied((a) => ({ filters, turn: a.turn + 1 }));
  };

  const exportCsv = async () => {
    setExporting(true);
    setError(null);
    try {
      download(await auditApi.exportCsv(applied.filters), "audit-events.csv");
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setExporting(false);
    }
  };

  return (
    <AdminShell
      page="audit"
      title="Audit log"
      note="Who did what, and when. Exports are recorded here too."
      onLeave={onLeave}
    >
      <div className="grid gap-4">
        <Filters value={draft} onChange={setDraft} onApply={() => apply(draft)} />
        <Button
          variant="secondary"
          size="sm"
          className="justify-self-start"
          disabled={exporting}
          onClick={exportCsv}
        >
          Export CSV
        </Button>
        {error && (
          <p role="alert" className="text-destructive">
            {error}
          </p>
        )}
        <Log
          key={applied.turn}
          filters={applied.filters}
          onActor={(actorId) => apply({ ...applied.filters, actorId })}
        />
      </div>
    </AdminShell>
  );
}

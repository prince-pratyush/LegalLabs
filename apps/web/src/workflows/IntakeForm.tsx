import type { FileRef, InputBlock } from "@legallabs/contracts";
import { Checkbox, Field, Input, NativeSelect, Textarea } from "@legallabs/ui";
import { useEffect, useState } from "react";
import { api } from "../api.js";
import { tableApi } from "../tables/api.js";
import { vaultApi } from "../vaults/api.js";
import { messageOf } from "../vaults/shared.js";
import type { InputValue } from "./api.js";

export type Answers = Record<string, InputValue>;

const isEmpty = (v: InputValue | undefined) =>
  v === undefined || (typeof v === "string" ? v.trim() === "" : v.length === 0);

const hasDefault = (b: InputBlock) =>
  (b.type === "user_input.file" && ((b.default_files?.length ?? 0) > 0 || b.min === 0)) ||
  (b.type === "user_input.text" && b.default_text !== undefined) ||
  (b.type === "user_input.select" && (b.default_option_ids?.length ?? 0) > 0) ||
  (b.type === "user_input.review_table" && b.default_table_id !== undefined);

/** Whether the server would accept these answers; it checks again before anything runs. */
export function complete(inputs: readonly InputBlock[], answers: Answers): boolean {
  return inputs.every((b) => {
    const value = answers[b.label];
    if (isEmpty(value)) return b.optional || hasDefault(b);
    if (b.type !== "user_input.file") return true;
    const count = (value as FileRef[]).length;
    return count >= b.min && count <= b.max;
  });
}

/** Only what was filled in; anything left empty falls back to the workflow's default. */
export const filled = (answers: Answers): Answers =>
  Object.fromEntries(Object.entries(answers).filter(([, v]) => !isEmpty(v)));

/** One control for each of a workflow's input blocks, keyed by the block's label. */
export function IntakeForm({
  inputs,
  answers,
  onChange,
}: {
  inputs: readonly InputBlock[];
  answers: Answers;
  onChange: (label: string, value: InputValue) => void;
}) {
  return inputs.map((block) => (
    <InputControl
      key={block.id}
      block={block}
      value={answers[block.label]}
      onChange={(value) => onChange(block.label, value)}
    />
  ));
}

function InputControl({
  block,
  value,
  onChange,
}: {
  block: InputBlock;
  value: InputValue | undefined;
  onChange: (value: InputValue) => void;
}) {
  const hint = `${block.prompt}${block.optional ? " (optional)" : ""}`;
  switch (block.type) {
    case "user_input.file":
      return (
        <FileInput
          block={block}
          hint={hint}
          value={(value as FileRef[] | undefined) ?? []}
          onChange={onChange}
        />
      );
    case "user_input.text":
      return (
        <Field label={block.label} hint={hint}>
          {(props) => {
            const shared = {
              ...props,
              value: (value as string | undefined) ?? "",
              maxLength: block.max_chars,
            };
            return block.multiline ? (
              <Textarea {...shared} rows={4} onChange={(e) => onChange(e.target.value)} />
            ) : (
              <Input {...shared} onChange={(e) => onChange(e.target.value)} />
            );
          }}
        </Field>
      );
    case "user_input.select":
      if (!block.multiple) {
        return (
          <Field label={block.label} hint={hint}>
            {(props) => (
              <NativeSelect
                {...props}
                value={(value as string | undefined) ?? ""}
                onChange={(e) => onChange(e.target.value)}
              >
                <option value="">Choose one</option>
                {block.options.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.label}
                  </option>
                ))}
              </NativeSelect>
            )}
          </Field>
        );
      }
      return (
        <Choices
          legend={block.label}
          hint={hint}
          options={block.options}
          chosen={(value as string[] | undefined) ?? []}
          onChange={onChange}
        />
      );
    case "user_input.review_table":
      return (
        <TableInput
          label={block.label}
          hint={hint}
          value={(value as string | undefined) ?? ""}
          onChange={onChange}
        />
      );
  }
}

function Choices({
  legend,
  hint,
  options,
  chosen,
  onChange,
}: {
  legend: string;
  hint?: string;
  options: readonly { id: string; label: string }[];
  chosen: readonly string[];
  onChange: (chosen: string[]) => void;
}) {
  return (
    <fieldset className="grid gap-1">
      <legend className="text-ui font-medium">{legend}</legend>
      {hint && <p className="text-caption text-fg-muted">{hint}</p>}
      {options.map((o) => (
        <div key={o.id} className="flex items-center gap-1 text-dense">
          <Checkbox
            aria-label={o.label}
            checked={chosen.includes(o.id)}
            onCheckedChange={(on) =>
              onChange(on === true ? [...chosen, o.id] : chosen.filter((id) => id !== o.id))
            }
          />
          <span className="truncate">{o.label}</span>
        </div>
      ))}
    </fieldset>
  );
}

/** Files the person can already read: their documents and whole vaults. */
function FileInput({
  block,
  hint,
  value,
  onChange,
}: {
  block: Extract<InputBlock, { type: "user_input.file" }>;
  hint: string;
  value: FileRef[];
  onChange: (files: FileRef[]) => void;
}) {
  const [options, setOptions] = useState<{ id: string; label: string; ref: FileRef }[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    const add = (kind: FileRef["kind"], items: { id: string; name: string }[], suffix = "") =>
      live &&
      setOptions((current) => [
        ...current.filter((o) => o.ref.kind !== kind),
        ...items.map((i) => ({
          id: i.id,
          label: `${i.name}${suffix}`,
          ref: { kind, ref: i.id },
        })),
      ]);
    api.documents().then(
      (docs) =>
        add(
          "upload",
          docs.filter((d) => d.status === "indexed"),
        ),
      (err) => live && setError(messageOf(err)),
    );
    vaultApi.list().then(
      (vaults) => add("vault", vaults, " (whole vault)"),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, []);

  return (
    <div className="grid gap-1">
      <Choices
        legend={block.label}
        hint={`${hint}. Choose ${block.min} to ${block.max} from your documents and vaults.`}
        options={options}
        chosen={value.map((f) => f.ref)}
        onChange={(ids) => onChange(options.filter((o) => ids.includes(o.id)).map((o) => o.ref))}
      />
      {error && (
        <p role="alert" className="text-caption text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}

function TableInput({
  label,
  hint,
  value,
  onChange,
}: {
  label: string;
  hint: string;
  value: string;
  onChange: (id: string) => void;
}) {
  const [tables, setTables] = useState<{ id: string; name: string }[]>([]);
  useEffect(() => {
    tableApi.list(false).then(setTables, () => setTables([]));
  }, []);
  return (
    <Field label={label} hint={hint}>
      {(props) => (
        <NativeSelect {...props} value={value} onChange={(e) => onChange(e.target.value)}>
          <option value="">Choose a review table</option>
          {tables.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </NativeSelect>
      )}
    </Field>
  );
}

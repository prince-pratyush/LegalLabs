// The review-table templates every workspace starts with (RVT-009). JSON stays outside src so
// non-developers can edit it. They are drafting aids, not legal advice: a lawyer should check
// them before a team relies on them.
import { z } from "zod";
import templates from "../templates/review-tables.json" with { type: "json" };
import { ColumnDef } from "./review-table-template.js";

const BuiltinTemplate = z
  .object({
    key: z.string().regex(/^[a-z][a-z0-9-]{0,59}$/),
    name: z.string().min(1).max(120),
    description: z.string().max(1_000),
    instructions: z.string().max(4_000),
    categories: z.array(z.string().min(1).max(60)).max(20),
    columns: z.array(ColumnDef).min(1),
  })
  .strict();
export type BuiltinTemplate = z.infer<typeof BuiltinTemplate>;

// Parsed at load so a bad edit to the JSON fails on import, not in a workspace.
export const BUILTIN_TEMPLATES: readonly BuiltinTemplate[] = z
  .array(BuiltinTemplate)
  .parse(templates);

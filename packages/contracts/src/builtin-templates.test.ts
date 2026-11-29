import { describe, expect, it } from "vitest";
import { BUILTIN_TEMPLATES, parseColumnOptions, templateOrder } from "./index.js";

describe("built-in review table templates", () => {
  it("are at least fifteen, with distinct keys and names", () => {
    expect(BUILTIN_TEMPLATES.length).toBeGreaterThanOrEqual(15);
    expect(new Set(BUILTIN_TEMPLATES.map((t) => t.key)).size).toBe(BUILTIN_TEMPLATES.length);
    expect(new Set(BUILTIN_TEMPLATES.map((t) => t.name)).size).toBe(BUILTIN_TEMPLATES.length);
  });

  it.each(BUILTIN_TEMPLATES.map((t) => [t.key, t] as const))("%s can make its table", (_, t) => {
    for (const column of t.columns) {
      expect(parseColumnOptions(column.type, column.options).success, column.label).toBe(true);
    }
    expect(templateOrder(t.columns)).not.toBeNull();
    expect(new Set(t.columns.map((c) => c.key)).size).toBe(t.columns.length);
    expect(t.description).toContain("Not legal advice");
  });
});

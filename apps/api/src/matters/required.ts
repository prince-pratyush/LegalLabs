import type pg from "pg";

/** Whether the workspace asks for a matter on every question and run (SPC-006). */
export async function matterRequired(db: pg.PoolClient): Promise<boolean> {
  const { rows } = await db.query<{ required: boolean }>(
    `select coalesce((select require_for_queries from core.matter_options
                       where workspace_id = core.current_workspace_id()), false) required`,
  );
  return rows[0]?.required === true;
}

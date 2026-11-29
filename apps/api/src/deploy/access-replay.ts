import type pg from "pg";

// A backup holds who could get in on the day it was taken. This records who can get in now, so
// a restore can take away again whatever was taken away since. It only ever narrows: nothing
// granted after the backup point is granted by a restore.

type Row = Record<string, unknown>;

export interface AccessRecord {
  workspaces: string[];
  users: Row[];
  roles: Row[];
  group_members: Row[];
  shares: Row[];
  playbook_grants: Row[];
  space_members: Row[];
  live_tokens: string[];
  walls: Row[];
  holds: Row[];
  model_policies: Row[];
  closed_guests: Row[];
}

const READ: Record<Exclude<keyof AccessRecord, "workspaces" | "live_tokens">, string> = {
  users: `select id, workspace_id, status, role_id, extra_permissions from core."user"`,
  roles: "select id, permissions from core.role",
  group_members: "select group_id, user_id from core.group_member",
  shares: `select object_type, object_id, principal_type, principal_id, level
             from core.share_grant`,
  playbook_grants:
    "select playbook_id, principal_type, principal_id, level from work.playbook_grant",
  space_members: "select space_id, principal_type, principal_id, role from work.space_member",
  walls: "select * from core.wall",
  holds: "select * from retention.hold",
  model_policies: "select workspace_id, zdr_only, region_only from admin.model_policy",
  closed_guests: `select user_id, deactivated_at from core.guest_profile
                   where deactivated_at is not null`,
};

export async function readAccess(client: pg.Client): Promise<AccessRecord> {
  const record: Row = {};
  for (const [name, sql] of Object.entries(READ)) record[name] = (await client.query(sql)).rows;
  const ids = async (sql: string) =>
    (await client.query<{ id: string }>(sql)).rows.map((r) => r.id);
  record.workspaces = await ids("select id from core.workspace");
  record.live_tokens = await ids("select id from core.api_token where revoked_at is null");
  return record as unknown as AccessRecord;
}

// Grants keyed by what they are about, so a grant removed and made again is the same one.
function grants(table: string, keys: [string, string][], level: string, ranks: string[]) {
  const columns = keys.map(([name, type]) => `${name} ${type}`).join(", ");
  const same = keys.map(([name]) => `r.${name} = t.${name}`).join(" and ");
  const rank = (column: string) => `array_position('{${ranks.join(",")}}'::text[], ${column})`;
  return {
    removed: `delete from ${table} t where t.workspace_id = any ($2::uuid[]) and not exists
                (select 1 from jsonb_to_recordset($1::jsonb) r(${columns}) where ${same})`,
    lowered: `update ${table} t set ${level} = r.${level}
                from jsonb_to_recordset($1::jsonb) r(${columns}, ${level} text)
               where ${same} and ${rank(`r.${level}`)} < ${rank(`t.${level}`)}`,
  };
}

const PRINCIPAL: [string, string][] = [
  ["principal_type", "text"],
  ["principal_id", "uuid"],
];
const SHARES = grants(
  "core.share_grant",
  [["object_type", "text"], ["object_id", "uuid"], ...PRINCIPAL],
  "level",
  ["view", "run", "edit", "full"],
);
const PLAYBOOKS = grants("work.playbook_grant", [["playbook_id", "uuid"], ...PRINCIPAL], "level", [
  "view",
  "edit",
  "manage",
]);
const SPACES = grants("work.space_member", [["space_id", "uuid"], ...PRINCIPAL], "role", [
  "collaborator",
  "admin",
]);

const USERS = `jsonb_to_recordset($1::jsonb)
  r(id uuid, status text, role_id uuid, extra_permissions text[])`;

// The principal a wall names has to exist, or the wall can't be written.
const PRINCIPAL_EXISTS = `case w.principal_type
  when 'user' then exists (select 1 from core."user" u where u.id = w.principal_id)
  else exists (select 1 from core."group" g where g.id = w.principal_id) end`;
const NEW_DENIALS = `jsonb_populate_recordset(null::core.wall, $1::jsonb) w
  where w.effect = 'deny'
    and exists (select 1 from core.matter m where m.id = w.matter_id)
    and not exists (select 1 from core.wall x where x.matter_id = w.matter_id
      and x.principal_type = w.principal_type and x.principal_id = w.principal_id
      and x.effect = w.effect and x.provider = w.provider)`;

export interface AccessReplay {
  /** Rows narrowed, by what was done. */
  changed: Record<string, number>;
  /** Walls naming someone the backup doesn't hold, to be put back by hand. */
  unplaced_walls: number;
}

export async function applyAccess(client: pg.Client, record: AccessRecord): Promise<AccessReplay> {
  const changed: Record<string, number> = {};
  const run = async (what: string, sql: string, rows: unknown[], scoped = false) => {
    const params: unknown[] = [JSON.stringify(rows)];
    if (scoped) params.push(record.workspaces);
    const { rowCount } = await client.query(sql, params);
    if (rowCount) changed[what] = (changed[what] ?? 0) + rowCount;
  };

  await run(
    "accounts closed",
    `update core."user" u set status = r.status from ${USERS}
      where u.id = r.id and u.status <> r.status
        and r.status in ('suspended', 'deprovisioned')`,
    record.users,
  );
  await run(
    "accounts closed",
    `update core."user" u set status = 'deprovisioned'
      where u.workspace_id = any ($2::uuid[]) and u.status <> 'deprovisioned'
        and not exists (select 1 from ${USERS} where r.id = u.id)`,
    record.users,
    true,
  );
  await run(
    "roles changed",
    `update core."user" u set role_id = r.role_id from ${USERS}
      where u.id = r.id and u.role_id is distinct from r.role_id
        and (r.role_id is null or exists (select 1 from core.role x where x.id = r.role_id))`,
    record.users,
  );
  await run(
    "permissions removed",
    `update core."user" u set extra_permissions =
        array(select unnest(u.extra_permissions) intersect select unnest(r.extra_permissions))
       from ${USERS} where u.id = r.id and not u.extra_permissions <@ r.extra_permissions`,
    record.users,
  );
  await run(
    "permissions removed",
    `update core.role t set permissions =
        array(select unnest(t.permissions) intersect select unnest(r.permissions))
       from jsonb_to_recordset($1::jsonb) r(id uuid, permissions text[])
      where t.id = r.id and not t.permissions <@ r.permissions`,
    record.roles,
  );
  await run(
    "group memberships removed",
    `delete from core.group_member t where t.workspace_id = any ($2::uuid[]) and not exists
       (select 1 from jsonb_to_recordset($1::jsonb) r(group_id uuid, user_id uuid)
         where r.group_id = t.group_id and r.user_id = t.user_id)`,
    record.group_members,
    true,
  );
  for (const [sql, rows] of [
    [SHARES, record.shares],
    [PLAYBOOKS, record.playbook_grants],
    [SPACES, record.space_members],
  ] as const) {
    await run("grants removed", sql.removed, rows, true);
    await run("grants lowered", sql.lowered, rows);
  }
  await run(
    "tokens revoked",
    `update core.api_token set revoked_at = now()
      where revoked_at is null and workspace_id = any ($2::uuid[])
        and id::text not in (select jsonb_array_elements_text($1::jsonb))`,
    record.live_tokens,
    true,
  );
  await run(
    "walls put back",
    `insert into core.wall select w.* from ${NEW_DENIALS} and ${PRINCIPAL_EXISTS}
     on conflict do nothing`,
    record.walls,
  );
  await run(
    "wall exceptions removed",
    `delete from core.wall t where t.effect = 'allow' and t.workspace_id = any ($2::uuid[])
       and not exists (select 1 from jsonb_populate_recordset(null::core.wall, $1::jsonb) r
         where r.matter_id = t.matter_id and r.principal_type = t.principal_type
           and r.principal_id = t.principal_id and r.effect = t.effect
           and r.provider = t.provider)`,
    record.walls,
    true,
  );
  await run(
    "legal holds put back",
    `insert into retention.hold
     select h.* from jsonb_populate_recordset(null::retention.hold, $1::jsonb) h
      where exists (select 1 from core.workspace w where w.id = h.workspace_id)
     on conflict do nothing`,
    record.holds,
  );
  await run(
    "model rules tightened",
    `insert into admin.model_policy (workspace_id, zdr_only, region_only)
     select r.workspace_id, r.zdr_only, r.region_only
       from jsonb_to_recordset($1::jsonb) r(workspace_id uuid, zdr_only boolean, region_only text)
      where exists (select 1 from core.workspace w where w.id = r.workspace_id)
        and (r.zdr_only or r.region_only is not null)
     on conflict (workspace_id) do update
       set zdr_only = admin.model_policy.zdr_only or excluded.zdr_only,
           region_only = coalesce(excluded.region_only, admin.model_policy.region_only)`,
    record.model_policies,
  );
  await run(
    "guests closed",
    `update core.guest_profile t set deactivated_at = r.deactivated_at
       from jsonb_to_recordset($1::jsonb) r(user_id uuid, deactivated_at timestamptz)
      where t.user_id = r.user_id and t.deactivated_at is null`,
    record.closed_guests,
  );

  const unplaced = await client.query(
    `select 1 from ${NEW_DENIALS} and not (${PRINCIPAL_EXISTS})`,
    [JSON.stringify(record.walls)],
  );
  return { changed, unplaced_walls: unplaced.rowCount ?? 0 };
}

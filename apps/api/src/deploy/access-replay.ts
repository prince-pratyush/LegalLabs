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
  /** Who a deny wall actually stops, whether it names them or a group they are in. */
  denied: Row[];
  matters: Row[];
  space_resources: Row[];
  removed_parties: Row[];
  group_roles: Row[];
  identities: Row[];
  token_expiries: Row[];
  connections: Row[];
  /** Restores this database has been through, to tell whether it lacks anything. */
  restores: { at: string; backup_point: string | null; access_replayed: boolean }[];
}

const READ: Record<Exclude<keyof AccessRecord, "workspaces" | "live_tokens">, string> = {
  users: `select id, workspace_id, status, role_id, extra_permissions from core."user"`,
  roles: "select id, permissions from core.role",
  group_members: "select group_id, user_id from core.group_member",
  shares: `select object_type, object_id, principal_type, principal_id, level,
                  expires_at::text from core.share_grant`,
  playbook_grants:
    "select playbook_id, principal_type, principal_id, level from work.playbook_grant",
  space_members: "select space_id, principal_type, principal_id, role from work.space_member",
  walls: "select * from core.wall",
  holds: "select * from retention.hold",
  model_policies: "select workspace_id, zdr_only, region_only from admin.model_policy",
  closed_guests: `select user_id, deactivated_at from core.guest_profile
                   where deactivated_at is not null`,
  denied: `select distinct w.matter_id, w.workspace_id, u.user_id from core.wall w
             cross join lateral (
               select w.principal_id as user_id where w.principal_type = 'user'
               union all
               select g.user_id from core.group_member g
                where w.principal_type = 'group' and g.group_id = w.principal_id) u
            where w.effect = 'deny'`,
  matters: `select id, wall_mode, allow_in_queries, require_walls_for_sharing, model_policy
              from core.matter`,
  space_resources: `select space_id, resource_type, resource_id, access, per_party
                      from work.space_resource`,
  removed_parties: "select id, removed_at from work.space_party where removed_at is not null",
  group_roles: "select group_id, role_id, state from scim.group_role",
  identities: "select workspace_id, user_id, issuer, subject from core.external_identity",
  token_expiries: "select id, expires_at::text from core.api_token",
  connections: "select party_id, status from work.space_connection",
  restores: `select to_char(at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at,
                    details ->> 'backup_point' as backup_point,
                    coalesce((details ->> 'access_replayed')::boolean, false) as access_replayed
               from admin.audit_event where action = 'restore.completed'`,
};

export async function readAccess(client: pg.Client): Promise<AccessRecord> {
  const record: Row = {};
  // One snapshot, so an export taken while serving agrees with itself.
  await client.query("begin isolation level repeatable read read only");
  for (const [name, sql] of Object.entries(READ)) record[name] = (await client.query(sql)).rows;
  const ids = async (sql: string) =>
    (await client.query<{ id: string }>(sql)).rows.map((r) => r.id);
  record.workspaces = await ids("select id from core.workspace");
  record.live_tokens = await ids("select id from core.api_token where revoked_at is null");
  await client.query("commit");
  return record as unknown as AccessRecord;
}

// Grants keyed by what they are about, so a grant removed and made again is the same one.
function grants(table: string, keys: [string, string][], level: string, rank: string) {
  const columns = keys.map(([name, type]) => `${name} ${type}`).join(", ");
  const same = keys.map(([name]) => `r.${name} = t.${name}`).join(" and ");
  const of = (column: string) => rank.replace("%", column);
  return {
    columns,
    same,
    removed: `delete from ${table} t where t.workspace_id = any ($2::uuid[]) and not exists
                (select 1 from jsonb_to_recordset($1::jsonb) r(${columns}) where ${same})`,
    lowered: `update ${table} t set ${level} = r.${level}
                from jsonb_to_recordset($1::jsonb) r(${columns}, ${level} text)
               where ${same} and ${of(`r.${level}`)} < ${of(`t.${level}`)}`,
  };
}

const PRINCIPAL: [string, string][] = [
  ["principal_type", "text"],
  ["principal_id", "uuid"],
];
// The database's own ordering of share levels.
const LEVEL = "core.level_rank(%)";
const SHARES = grants(
  "core.share_grant",
  [["object_type", "text"], ["object_id", "uuid"], ...PRINCIPAL],
  "level",
  LEVEL,
);
const PLAYBOOKS = grants(
  "work.playbook_grant",
  [["playbook_id", "uuid"], ...PRINCIPAL],
  "level",
  "array_position('{view,edit,manage}'::text[], %)",
);
const SPACES = grants(
  "work.space_member",
  [["space_id", "uuid"], ...PRINCIPAL],
  "role",
  "array_position('{collaborator,admin}'::text[], %)",
);
const RESOURCES = grants(
  "work.space_resource",
  [
    ["space_id", "uuid"],
    ["resource_type", "text"],
    ["resource_id", "uuid"],
  ],
  "access",
  LEVEL,
);

// A published playbook with no view grant is open to everyone who may use playbooks, so the
// last one is kept when the record still restricts it to someone.
const LAST_VIEW = `t.level = 'view' and exists (select 1 from jsonb_to_recordset($1::jsonb)
    r(playbook_id uuid, level text) where r.playbook_id = t.playbook_id and r.level = 'view')
  and not exists (select 1 from work.playbook_grant k
    join jsonb_to_recordset($1::jsonb) r(${PLAYBOOKS.columns}) on r.playbook_id = k.playbook_id
     and r.principal_type = k.principal_type and r.principal_id = k.principal_id
    where k.playbook_id = t.playbook_id and k.level = 'view')`;

// What a set of permissions covers: '*' covers everything.
const covers = (wide: string, narrow: string) => `('*' = any (${wide}) or ${narrow} <@ ${wide})`;
const narrowed = (current: string, recorded: string) =>
  `case when '*' = any (${current}) then ${recorded}
        else array(select unnest(${current}) intersect select unnest(${recorded})) end`;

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
  /** Matters that admit only listed people and list nobody: their lists have to be re-added. */
  closed_matters: string[];
  /** Workspaces left with nobody holding every permission. */
  unowned_workspaces: string[];
  /** Playbooks where a view grant the newest record no longer has was kept (LAST_VIEW). */
  kept_view_limits: string[];
}

export async function applyAccess(
  client: pg.Client,
  record: AccessRecord,
  /** The newest record being applied: a view limit it still holds is never removed. */
  newest: AccessRecord = record,
): Promise<AccessReplay> {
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
      where u.id = r.id and u.status <> r.status and u.status <> 'deprovisioned'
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
  // Permissions first, so roles are compared as they will be.
  await run(
    "permissions removed",
    `update core.role t set permissions = ${narrowed("t.permissions", "r.permissions")}
       from jsonb_to_recordset($1::jsonb) r(id uuid, permissions text[])
      where t.id = r.id and not ${covers("r.permissions", "t.permissions")}`,
    record.roles,
  );
  await run(
    "permissions removed",
    `update core."user" u
        set extra_permissions = ${narrowed("u.extra_permissions", "r.extra_permissions")}
       from ${USERS} where u.id = r.id
        and not ${covers("r.extra_permissions", "u.extra_permissions")}`,
    record.users,
  );
  // A role is moved only downwards. One that can't be shown to be no wider is taken away,
  // unless the record shows it as at least what the person already has.
  const role = (id: string) => `(select x.permissions from core.role x where x.id = ${id})::text[]`;
  const had = `coalesce(${role("u.role_id")}, '{}')`;
  await run(
    "roles lowered",
    `update core."user" u set role_id = r.role_id from ${USERS}
      where u.id = r.id and u.role_id is distinct from r.role_id and u.role_id is not null
        and ${role("r.role_id")} is not null and ${covers(had, role("r.role_id"))}`,
    record.users,
  );
  await client.query(
    "create temp table recorded_role (id uuid, permissions text[]) on commit drop",
  );
  await client.query(
    `insert into recorded_role select * from
       jsonb_to_recordset($1::jsonb) r(id uuid, permissions text[])`,
    [JSON.stringify(record.roles)],
  );
  const later = "(select x.permissions from recorded_role x where x.id = r.role_id)::text[]";
  await run(
    "roles removed",
    `update core."user" u set role_id = null from ${USERS}
      where u.id = r.id and u.role_id is not null and u.role_id is distinct from r.role_id
        and not coalesce(${covers(role("r.role_id"), had)}, false)
        and not coalesce(${covers(later, had)}, false)`,
    record.users,
  );
  await client.query("drop table recorded_role");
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
    [SPACES, record.space_members],
    [RESOURCES, record.space_resources],
  ] as const) {
    await run("grants removed", sql.removed, rows, true);
    await run("grants lowered", sql.lowered, rows);
  }
  await run("grants lowered", PLAYBOOKS.lowered, record.playbook_grants);
  // A view limit an older record lacks may be back since; removing it could open the playbook.
  const limits = newest.playbook_grants.filter((g) => g.level === "view");
  await run(
    "grants removed",
    `${PLAYBOOKS.removed} and not (${LAST_VIEW})`,
    [...record.playbook_grants, ...limits],
    true,
  );
  await run(
    "grants shortened",
    `update core.share_grant t set expires_at = r.expires_at
       from jsonb_to_recordset($1::jsonb) r(${SHARES.columns}, expires_at timestamptz)
      where ${SHARES.same} and r.expires_at is not null
        and (t.expires_at is null or r.expires_at < t.expires_at)`,
    record.shares,
  );
  await run(
    "parties removed",
    `update work.space_party t set removed_at = r.removed_at
       from jsonb_to_recordset($1::jsonb) r(id uuid, removed_at timestamptz)
      where t.id = r.id and t.removed_at is null`,
    record.removed_parties,
  );
  await run(
    "connections withdrawn",
    `update work.space_connection t set status = r.status
       from jsonb_to_recordset($1::jsonb) r(party_id uuid, status text)
      where t.party_id = r.party_id and t.status = 'resolved' and r.status <> 'resolved'`,
    record.connections,
  );
  // A party's level is the lower of the two, kept only for a party the backup can still share
  // with. A key left out gives that party nothing.
  const lower = `coalesce((
    select jsonb_object_agg(k.key, case
        when core.level_rank(r.per_party ->> k.key) < core.level_rank(k.value)
        then r.per_party ->> k.key else k.value end)
      from jsonb_each_text(t.per_party) k
     where k.value <> 'none' and coalesce(r.per_party ->> k.key, 'none') <> 'none'
       and exists (select 1 from work.space_party p
             join work.space_connection c on c.party_id = p.id
            where p.id::text = k.key and p.space_id = t.space_id
              and p.removed_at is null and c.status = 'resolved')), '{}'::jsonb)`;
  await run(
    "grants lowered",
    `update work.space_resource t set per_party = ${lower}
       from jsonb_to_recordset($1::jsonb) r(${RESOURCES.columns}, per_party jsonb)
      where ${RESOURCES.same} and t.per_party <> '{}' and t.per_party is distinct from ${lower}`,
    record.space_resources,
  );
  await run(
    "group role mappings removed",
    `delete from scim.group_role t where t.workspace_id = any ($2::uuid[]) and not exists
       (select 1 from jsonb_to_recordset($1::jsonb) r(group_id uuid, role_id uuid, state text)
         where r.group_id = t.group_id and r.role_id = t.role_id
           and (r.state = 'active' or t.state = 'pending'))`,
    record.group_roles,
    true,
  );
  await run(
    "sign-in links removed",
    `delete from core.external_identity t where t.workspace_id = any ($2::uuid[]) and not exists
       (select 1 from jsonb_to_recordset($1::jsonb) r(user_id uuid, issuer text, subject text)
         where r.user_id = t.user_id and r.issuer = t.issuer and r.subject = t.subject)`,
    record.identities,
    true,
  );
  await run(
    "tokens shortened",
    `update core.api_token t set expires_at = r.expires_at
       from jsonb_to_recordset($1::jsonb) r(id uuid, expires_at timestamptz)
      where t.id = r.id and r.expires_at < t.expires_at`,
    record.token_expiries,
  );
  await run(
    "matters restricted",
    `update core.matter t set
        wall_mode = case when r.wall_mode = 'allow_list' then 'allow_list' else t.wall_mode end,
        allow_in_queries = t.allow_in_queries and r.allow_in_queries,
        require_walls_for_sharing = t.require_walls_for_sharing or r.require_walls_for_sharing,
        model_policy = case
          when r.model_policy is null or r.model_policy = t.model_policy then t.model_policy
          else jsonb_build_object(
            'deny_providers', (select coalesce(jsonb_agg(distinct v), '[]')
              from jsonb_array_elements(coalesce(t.model_policy -> 'deny_providers', '[]') ||
                coalesce(r.model_policy -> 'deny_providers', '[]')) v),
            'deny_models', (select coalesce(jsonb_agg(distinct v), '[]')
              from jsonb_array_elements(coalesce(t.model_policy -> 'deny_models', '[]') ||
                coalesce(r.model_policy -> 'deny_models', '[]')) v)) end
       from jsonb_to_recordset($1::jsonb) r(id uuid, wall_mode text, allow_in_queries boolean,
              require_walls_for_sharing boolean, model_policy jsonb)
      where t.id = r.id
        and ((r.wall_mode = 'allow_list' and t.wall_mode <> 'allow_list')
          or (t.allow_in_queries and not r.allow_in_queries)
          or (r.require_walls_for_sharing and not t.require_walls_for_sharing)
          or (r.model_policy is not null and r.model_policy is distinct from t.model_policy))`,
    record.matters,
  );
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
  // Named one by one too: the groups they were walled through may differ in the backup.
  await run(
    "walls put back",
    `insert into core.wall (workspace_id, matter_id, principal_type, principal_id, effect, provider)
     select r.workspace_id, r.matter_id, 'user', r.user_id, 'deny', 'internal'
       from jsonb_to_recordset($1::jsonb) r(workspace_id uuid, matter_id uuid, user_id uuid)
      where exists (select 1 from core.matter m where m.id = r.matter_id)
        and exists (select 1 from core."user" u where u.id = r.user_id)
        and not exists (select 1 from core.wall w where w.matter_id = r.matter_id
          and w.effect = 'deny' and (
            (w.principal_type = 'user' and w.principal_id = r.user_id)
            or (w.principal_type = 'group' and exists (select 1 from core.group_member g
                  where g.group_id = w.principal_id and g.user_id = r.user_id))))
     on conflict do nothing`,
    record.denied,
  );
  await run(
    "wall exceptions removed",
    `delete from core.wall t where t.effect = 'allow' and t.workspace_id = any ($2::uuid[])
       and not exists (select 1 from jsonb_populate_recordset(null::core.wall, $1::jsonb) r
         where r.matter_id = t.matter_id and r.principal_type = t.principal_type
           and r.principal_id = t.principal_id and r.effect = t.effect)`,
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
           region_only = coalesce(admin.model_policy.region_only, excluded.region_only)`,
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
  const closed = await client.query<{ id: string }>(
    `select m.id from core.matter m where m.wall_mode = 'allow_list' and not exists
       (select 1 from core.wall w where w.matter_id = m.id and w.effect = 'allow')`,
  );
  const unowned = await client.query<{ id: string }>(
    `select w.id from core.workspace w where not exists (
       select 1 from core."user" u left join core.role x on x.id = u.role_id
        where u.workspace_id = w.id and u.status = 'active'
          and ('*' = any (u.extra_permissions) or '*' = any (coalesce(x.permissions, '{}'))))`,
  );
  const kept = await client.query<{ id: string }>(
    `select distinct t.playbook_id as id from work.playbook_grant t
      where t.level = 'view' and t.workspace_id = any ($2::uuid[]) and not exists
        (select 1 from jsonb_to_recordset($1::jsonb) r(${PLAYBOOKS.columns})
          where ${PLAYBOOKS.same})
      order by 1`,
    [JSON.stringify(newest.playbook_grants), newest.workspaces],
  );
  return {
    changed,
    kept_view_limits: kept.rows.map((r) => r.id),
    unplaced_walls: unplaced.rowCount ?? 0,
    closed_matters: closed.rows.map((r) => r.id),
    unowned_workspaces: unowned.rows.map((r) => r.id),
  };
}

/** A pending invitation may have been withdrawn since the backup, so each is sent again. */
export async function withdrawInvitations(client: pg.Client): Promise<number> {
  let withdrawn = 0;
  for (const [table, used] of [
    ["work.guest_invite", "accepted_at"],
    ["core.user_invite", "used_at"],
  ]) {
    const { rowCount } = await client.query(
      `update ${table} set revoked_at = now() where revoked_at is null and ${used} is null`,
    );
    withdrawn += rowCount ?? 0;
  }
  return withdrawn;
}

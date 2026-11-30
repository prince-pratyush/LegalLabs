import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate } from "@legallabs/db";
import { contentKey } from "@legallabs/storage";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  type Bucket,
  createBackup,
  exportLedger,
  type Ledger,
  openArchive,
  restoreBackup,
  sealArchive,
  verifyBackup,
} from "./backup.js";
import { assertNoIncompleteRestore } from "./posture.js";

// Real pg_dump and pg_restore against databases of the test's own; the bucket is in memory.
const server = inject("databaseUrl");
const named = (name: string) => {
  const url = new URL(server);
  url.pathname = `/${name}`;
  return url.toString();
};
const suffix = randomUUID().slice(0, 8);
const live = `ll_live_${suffix}`;
const clean = `ll_clean_${suffix}`;

function memoryBucket(): Bucket & { objects: Map<string, Uint8Array> } {
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
    async *list() {
      yield* [...objects.keys()];
    },
    get: async (key) => objects.get(key) ?? null,
    put: async (key, bytes) => void objects.set(key, bytes),
    delete: async (key) => void objects.delete(key),
  };
}

async function run<T extends pg.QueryResultRow>(url: string, sql: string, params: unknown[] = []) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query<T>(sql, params)).rows;
  } finally {
    await client.end();
  }
}

const bucket = memoryBucket();
const ids = {
  ws: "",
  user: "",
  kept: "",
  purged: "",
  binned: "",
  thread: "",
  keys: {} as Record<string, string>,
};
const quiet = () => {};
const kept: Ledger[] = [];
const keepRecord = async (record: Ledger) => void kept.push(record);

async function addDocument(url: string, name: string) {
  const bytes = new TextEncoder().encode(`${name} ${randomUUID()}`);
  const sha = createHash("sha256").update(bytes).digest();
  const [doc] = await run<{ id: string }>(
    url,
    `insert into content.document (workspace_id, owner_id, name, mime, size)
     values ($1, $2, $3, 'text/plain', $4) returning id`,
    [ids.ws, ids.user, name, bytes.length],
  );
  const id = doc?.id ?? "";
  await run(
    url,
    `insert into content.document_version (workspace_id, document_id, sha256, created_by)
     values ($1, $2, $3, $4)`,
    [ids.ws, id, sha, ids.user],
  );
  const key = contentKey(ids.ws, sha.toString("hex"));
  bucket.objects.set(key, bytes);
  ids.keys[name] = key;
  return id;
}

// Access that exists at the backup point and is taken away afterwards.
const access = {
  leaver: "",
  group: "",
  token: "",
  matter: "",
  share: "",
  raised: "",
  lawyer: "",
  admin: "",
  space: "",
  party: "",
  resource: "",
};

async function seedAccess(url: string) {
  const one = async (sql: string, params: unknown[]) =>
    (await run<{ id: string }>(url, `${sql} returning id`, params))[0]?.id ?? "";
  access.leaver = await one(
    `insert into core."user" (workspace_id, email, status, extra_permissions)
     values ($1, 'b@example.test', 'active', '{admin.audit,threads.use}')`,
    [ids.ws],
  );
  access.group = await one(`insert into core."group" (workspace_id, name) values ($1, 'Deal')`, [
    ids.ws,
  ]);
  await run(
    url,
    "insert into core.group_member (workspace_id, group_id, user_id) values ($1, $2, $3)",
    [ids.ws, access.group, access.leaver],
  );
  access.token = await one(
    `insert into core.api_token (workspace_id, principal_id, name, token_hash, scopes, expires_at)
     values ($1, $2, 'ci', $3, '{whoami}', now() + interval '1 day')`,
    [ids.ws, ids.user, randomBytes(32)],
  );
  access.share = await one(
    `insert into core.share_grant (workspace_id, object_type, object_id, principal_type,
                                   principal_id, level, granted_by)
     values ($1, 'document', $2, 'user', $3, 'edit', $4)`,
    [ids.ws, ids.kept, access.leaver, ids.user],
  );
  // Raised after the backup, so a restore must not follow it.
  access.raised = await one(
    `insert into core.share_grant (workspace_id, object_type, object_id, principal_type,
                                   principal_id, level, granted_by)
     values ($1, 'agent', $2, 'user', $3, 'run', $4)`,
    [ids.ws, randomUUID(), access.leaver, ids.user],
  );
  const role = (name: string, permissions: string) =>
    one("insert into core.role (workspace_id, name, permissions) values ($1, $2, $3)", [
      ids.ws,
      name,
      permissions,
    ]);
  access.lawyer = await role("Lawyer", "{threads.use}");
  access.admin = await role("Everything", "{*}");
  await run(url, `update core."user" set role_id = $2 where id = $1`, [ids.user, access.lawyer]);
  // An outside party sharing a vault at "view", later raised.
  access.space = await one(
    `insert into work.space (workspace_id, name, kind, created_by) values ($1, 'Deal', 'external', $2)`,
    [ids.ws, ids.user],
  );
  const party = async (name: string) => {
    const id = await one(
      `insert into work.space_party (workspace_id, space_id, name, domain, created_by)
       values ($1, $2, $3, $3 || '.test', $4)`,
      [ids.ws, access.space, name, ids.user],
    );
    await run(
      url,
      `insert into work.space_connection (workspace_id, space_id, party_id, status)
       values ($1, $2, $3, 'resolved')`,
      [ids.ws, access.space, id],
    );
    return id;
  };
  access.party = await party("one");
  access.resource = await one(
    `insert into work.space_resource (workspace_id, space_id, resource_type, resource_id, access,
                                      per_party, granted_by)
     values ($1, $2, 'vault', $3, 'edit', jsonb_build_object($4::text, 'view'), $5)`,
    [ids.ws, access.space, randomUUID(), access.party, ids.user],
  );
  access.matter = await one(
    `insert into core.matter (workspace_id, client_id, client_name, matter_number, matter_name,
                              created_by) values ($1, 'C1', 'Acme', 'M-1', 'Sale', $2)`,
    [ids.ws, ids.user],
  );
}

async function takeAway(url: string) {
  await run(
    url,
    `update core."user" set status = 'deprovisioned', extra_permissions = '{}' where id = $1`,
    [access.leaver],
  );
  await run(url, "delete from core.group_member where user_id = $1", [access.leaver]);
  await run(url, "update core.share_grant set level = 'view' where id = $1", [access.raised]);
  await run(url, `update core."user" set role_id = $2 where id = $1`, [ids.user, access.admin]);
  await run(url, "update core.matter set wall_mode = 'allow_list' where id = $1", [access.matter]);
  // The outside party raised since the backup: a restore keeps the lower level.
  await run(
    url,
    `update work.space_resource set per_party = jsonb_build_object($2::text, 'edit') where id = $1`,
    [access.resource, access.party],
  );
  await run(url, "update core.api_token set revoked_at = now() where id = $1", [access.token]);
  await run(url, "update core.share_grant set level = 'view' where id = $1", [access.share]);
  await run(
    url,
    `insert into core.wall (workspace_id, matter_id, principal_type, principal_id, effect)
     values ($1, $2, 'user', $3, 'deny')`,
    [ids.ws, access.matter, ids.user],
  );
  await run(
    url,
    `insert into retention.hold (workspace_id, object_type, object_id, reason, set_by)
     values ($1, 'matter', $2, 'dispute', $3)`,
    [ids.ws, access.matter, ids.user],
  );
}

beforeAll(async () => {
  for (const name of [live, clean]) await run(server, `create database ${name}`);
  await migrate(named(live));
  const url = named(live);
  const [ws] = await run<{ id: string }>(
    url,
    "insert into core.workspace (slug, name, region) values ($1, $1, 'au') returning id",
    [`bk-${suffix}`],
  );
  ids.ws = ws?.id ?? "";
  const [user] = await run<{ id: string }>(
    url,
    `insert into core."user" (workspace_id, email, status) values ($1, 'a@example.test', 'active')
     returning id`,
    [ids.ws],
  );
  ids.user = user?.id ?? "";
  ids.kept = await addDocument(url, "kept");
  ids.purged = await addDocument(url, "purged");
  ids.binned = await addDocument(url, "binned");
  const [thread] = await run<{ id: string }>(
    url,
    "insert into work.thread (workspace_id, owner_id, title) values ($1, $2, 't') returning id",
    [ids.ws, ids.user],
  );
  ids.thread = thread?.id ?? "";
  await run(
    url,
    `insert into core.session (workspace_id, user_id, token_hash, expires_at)
     values ($1, $2, $3, now() + interval '1 hour')`,
    [ids.ws, ids.user, randomBytes(32)],
  );
  await seedAccess(url);
  await run(url, `select set_config('app.workspace_id', $1, false)`, [ids.ws]);
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  await client.query("select set_config('app.workspace_id', $1, false)", [ids.ws]);
  await client.query("select admin.append_audit_event('workspace.created', 'system', null)");
  await client.end();
});

afterAll(async () => {
  for (const name of [live, clean])
    await run(server, `drop database if exists ${name} with (force)`);
});

const dir = mkdtempSync(join(tmpdir(), "legallabs-backup-test-"));
const backupDir = join(dir, "backup");

describe("backup", () => {
  it("dumps the database and every object, and counts what it holds", async () => {
    const manifest = await createBackup({
      databaseUrl: named(live),
      databases: [live],
      bucket,
      dir: backupDir,
      print: quiet,
    });
    expect(manifest.counts["content.document"]).toBe(3);
    expect(manifest.objects).toHaveLength(3);
    expect(manifest.snapshot_at).toMatch(/^\d{4}-/);
  });

  it("verifies by restoring to a scratch database it then drops", async () => {
    const report = await verifyBackup({ databaseUrl: named(live), dir: backupDir, print: quiet });
    expect(report.problems).toEqual([]);
    expect(report.audit_events).toBeGreaterThan(0);
    // Only its own: another test file may be verifying at the same time.
    const left = await run(server, "select 1 from pg_database where datname = $1", [
      report.scratch,
    ]);
    expect(left).toEqual([]);
  });

  it("fails verification when a file has changed or a count is off", async () => {
    const manifestPath = join(backupDir, "manifest.json");
    const original = readFileSync(manifestPath, "utf8");
    const manifest = JSON.parse(original);
    manifest.counts["content.document"] = 4;
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const objectPath = join(backupDir, "objects", ids.keys.kept ?? "");
    const bytes = readFileSync(objectPath);
    writeFileSync(objectPath, "tampered");
    const report = await verifyBackup({ databaseUrl: named(live), dir: backupDir, print: quiet });
    expect(report.problems.join("\n")).toMatch(/content\.document: 3 rows, expected 4/);
    expect(report.problems.join("\n")).toContain("does not match its checksum");
    writeFileSync(manifestPath, original);
    writeFileSync(objectPath, bytes);
  });

  it("travels as one encrypted file that only the passphrase opens", async () => {
    const file = join(dir, "backup.tar.gpg");
    await sealArchive(backupDir, file, "a passphrase long enough");
    expect(readFileSync(file).includes(Buffer.from("manifest.json"))).toBe(false);
    await expect(openArchive(file, join(dir, "wrong"), "not it")).rejects.toThrow();
    await openArchive(file, join(dir, "opened"), "a passphrase long enough");
    expect(readFileSync(join(dir, "opened", "manifest.json"), "utf8")).toBe(
      readFileSync(join(backupDir, "manifest.json"), "utf8"),
    );
  });
});

describe("restore replays later deletions (SEC-030)", () => {
  let ledger: Awaited<ReturnType<typeof exportLedger>>;

  beforeAll(async () => {
    // After the backup point: one file purged, one binned, one thread purged.
    await run(named(live), "delete from content.document where id = $1", [ids.purged]);
    bucket.objects.delete(ids.keys.purged ?? "");
    await run(
      named(live),
      `update content.document set deleted_at = now(), deleted_by = owner_id,
         deleted_reason = 'user' where id = $1`,
      [ids.binned],
    );
    await run(named(live), "delete from work.thread where id = $1", [ids.thread]);
    await takeAway(named(live));
    ledger = await exportLedger(named(live));
  });

  it("refuses without a record of what was deleted since", async () => {
    await expect(
      restoreBackup({
        keepRecord,
        databaseUrl: named(clean),
        database: clean,
        bucket: memoryBucket(),
        dir: backupDir,
        print: quiet,
      }),
    ).rejects.toThrow(/no record of later deletions/);
  });

  it("brings the data back into a clean database, without what was deleted", async () => {
    const restored = memoryBucket();
    const report = await restoreBackup({
      keepRecord,
      databaseUrl: named(clean),
      database: clean,
      bucket: restored,
      dir: backupDir,
      ledger,
      print: quiet,
    });
    const documents = await run<{ id: string; deleted: boolean }>(
      named(clean),
      "select id, deleted_at is not null as deleted from content.document",
    );
    expect(documents).toHaveLength(2);
    expect(documents.find((d) => d.id === ids.kept)?.deleted).toBe(false);
    expect(documents.find((d) => d.id === ids.binned)?.deleted).toBe(true);
    expect(await run(named(clean), "select 1 from work.thread")).toEqual([]);
    expect([...restored.objects.keys()].sort()).toEqual([ids.keys.kept, ids.keys.binned].sort());
    expect(report.replayed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ object_id: ids.purged, action: "purged" }),
        expect.objectContaining({ object_id: ids.binned, action: "binned" }),
        expect.objectContaining({ object_id: ids.thread, action: "purged" }),
      ]),
    );
    expect(report.replayed).toHaveLength(3);
  });

  it("signs everyone out and records the restore in the audit trail", async () => {
    expect(await run(named(clean), "select 1 from core.session where revoked_at is null")).toEqual(
      [],
    );
    const events = await run<{ action: string; details: { replayed_deletions: number } }>(
      named(clean),
      "select action, details from admin.audit_event where action = 'restore.completed'",
    );
    expect(events[0]?.details.replayed_deletions).toBe(3);
  });

  it("takes away again the access taken away since the backup", async () => {
    const [state] = await run<Record<string, unknown>>(
      named(clean),
      `select (select status from core."user" where id = $1) as status,
              (select extra_permissions from core."user" where id = $1) as permissions,
              (select count(*)::int from core.group_member where user_id = $1) as groups,
              (select revoked_at is not null from core.api_token where id = $2) as revoked,
              (select level from core.share_grant where id = $3) as level,
              (select count(*)::int from core.wall where matter_id = $4) as walls,
              (select count(*)::int from retention.hold where object_id = $4) as holds,
              (select level from core.share_grant where id = $5) as raised,
              (select role_id from core."user" where id = $6) as role,
              (select wall_mode from core.matter where id = $4) as wall_mode`,
      [access.leaver, access.token, access.share, access.matter, access.raised, ids.user],
    );
    expect(state).toEqual({
      status: "deprovisioned",
      permissions: [],
      groups: 0,
      revoked: true,
      level: "view",
      walls: 1,
      holds: 1,
      // Neither a raised level nor a promotion is carried over.
      raised: "run",
      role: access.lawyer,
      wall_mode: "allow_list",
    });
    const [resource] = await run<{ per_party: unknown }>(
      named(clean),
      "select per_party from work.space_resource where id = $1",
      [access.resource],
    );
    expect(resource?.per_party).toEqual({ [access.party]: "view" });
  });

  it("reads the record from the database it replaces, when that one still answers", async () => {
    const report = await restoreBackup({
      keepRecord,
      databaseUrl: named(live),
      database: live,
      bucket,
      dir: backupDir,
      print: quiet,
    });
    expect(report.replayed).toHaveLength(3);
    expect(await run(named(live), "select 1 from content.document")).toHaveLength(2);
    // The record survives, so a second restore from the same backup deletes them again.
    expect((await exportLedger(named(live)))?.entries.length).toBeGreaterThanOrEqual(3);
  });
});

describe("a restore that fails part-way (F-109)", () => {
  const broken = `ll_broken_${suffix}`;
  let ledger: Awaited<ReturnType<typeof exportLedger>>;
  let doc = "";
  let backup = "";
  const bucketOf = memoryBucket();

  const documents = () =>
    run<{ id: string }>(named(broken), "select id from content.document where id = $1", [doc]);
  const attempt = (target: Bucket) =>
    restoreBackup({
      keepRecord,
      databaseUrl: named(broken),
      database: broken,
      bucket: target,
      dir: backup,
      print: quiet,
    });

  beforeAll(async () => {
    await run(server, `create database ${broken}`);
    await restoreBackup({
      keepRecord,
      databaseUrl: named(broken),
      database: broken,
      bucket: bucketOf,
      dir: backupDir,
      acceptUnreplayed: true,
      acceptUnreplayedAccess: true,
      print: quiet,
    });
    backup = join(dir, "broken");
    await createBackup({
      databaseUrl: named(broken),
      databases: [broken],
      bucket: bucketOf,
      dir: backup,
      print: quiet,
    });
    // Deleted after the backup; only this database knows.
    const [row] = await run<{ id: string }>(
      named(broken),
      "select id from content.document where id = $1",
      [ids.kept],
    );
    doc = row?.id ?? "";
    await run(named(broken), "delete from content.document where id = $1", [doc]);
    ledger = await exportLedger(named(broken));
  });

  afterAll(async () => {
    for (const name of [broken, `${broken}_restoring`, `${broken}_old`]) {
      await run(server, `drop database if exists ${name} with (force)`);
    }
  });

  const failing: Bucket = {
    ...bucketOf,
    list: () => bucketOf.list(),
    put: async () => {
      throw new Error("the object store went away");
    },
  };

  it("leaves the database it was replacing, and its record, as they were", async () => {
    await expect(attempt(failing)).rejects.toThrow(/object store went away/);
    expect(await documents()).toEqual([]);
    expect((await exportLedger(named(broken)))?.entries.length).toBe(ledger?.entries.length);
  });

  it("marks the database so the API will not start on it", async () => {
    const pool = new pg.Pool({ connectionString: named(broken), max: 1 });
    await expect(assertNoIncompleteRestore(pool)).rejects.toThrow(/restore did not finish/);
    await pool.end();
  });

  it("still deletes it again when tried a second time, and lifts the mark", async () => {
    const report = await attempt(bucketOf);
    expect(report.replayed).toContainEqual(
      expect.objectContaining({ object_id: doc, action: "purged" }),
    );
    expect(await documents()).toEqual([]);
    const pool = new pg.Pool({ connectionString: named(broken), max: 1 });
    await expect(assertNoIncompleteRestore(pool)).resolves.toBeUndefined();
    await pool.end();
    expect(
      await run(server, "select 1 from pg_database where datname = any ($1)", [
        [`${broken}_restoring`, `${broken}_old`],
      ]),
    ).toEqual([]);
  });

  it("reports stored files the restored database knows nothing about (F-113)", async () => {
    const later = contentKey(ids.ws, "f".repeat(64));
    bucketOf.objects.set(later, new Uint8Array([1]));
    const report = await attempt(bucketOf);
    expect(report.unreferenced).toContain(later);
  });
});

describe("restoring a backup older than an earlier restore (F-142)", () => {
  const twice = `ll_twice_${suffix}`;
  const lines: string[] = [];
  const held: Ledger[] = [];
  const first = join(dir, "twice-first");
  const second = join(dir, "twice-second");
  const it_ = { ws: "", user: "", other: "", token: "", playbook: "" };
  const target = (backup: string, extra: Partial<Parameters<typeof restoreBackup>[0]> = {}) =>
    restoreBackup({
      databaseUrl: named(twice),
      database: twice,
      bucket: memoryBucket(),
      dir: backup,
      keepRecord: async (record) => void held.push(record),
      print: (line) => lines.push(line),
      ...extra,
    });
  const snapshot = (into: string) =>
    createBackup({
      databaseUrl: named(twice),
      databases: [twice],
      bucket: memoryBucket(),
      dir: into,
      print: quiet,
    });
  const revoked = async () =>
    (
      await run<{ revoked: boolean }>(
        named(twice),
        "select revoked_at is not null as revoked from core.api_token where id = $1",
        [it_.token],
      )
    )[0]?.revoked;
  const one = async (text: string, params: unknown[]) =>
    (await run<{ id: string }>(named(twice), `${text} returning id`, params))[0]?.id ?? "";

  beforeAll(async () => {
    await run(server, `create database ${twice}`);
    await migrate(named(twice));
    it_.ws = await one("insert into core.workspace (slug, name, region) values ($1, $1, 'au')", [
      `tw-${suffix}`,
    ]);
    const person = (email: string) =>
      one(`insert into core."user" (workspace_id, email, status) values ($1, $2, 'active')`, [
        it_.ws,
        email,
      ]);
    it_.user = await person("a@example.test");
    it_.other = await person("b@example.test");
    it_.token = await one(
      `insert into core.api_token (workspace_id, principal_id, name, token_hash, scopes, expires_at)
       values ($1, $2, 'ci', $3, '{whoami}', now() + interval '1 day')`,
      [it_.ws, it_.user, randomBytes(32)],
    );
    it_.playbook = randomUUID();
    const version = randomUUID();
    const client = new pg.Client({ connectionString: named(twice) });
    await client.connect();
    await client.query("begin");
    await client.query(
      `insert into work.playbook (id, workspace_id, owner_id, name, contract_type, version_id)
       values ($1, $2, $3, 'NDA', 'nda', $4)`,
      [it_.playbook, it_.ws, it_.user, version],
    );
    await client.query(
      `insert into work.playbook_version
         (id, workspace_id, playbook_id, no, name, contract_type, rules, created_by)
       values ($1, $2, $3, 1, 'NDA', 'nda', '[]', $4)`,
      [version, it_.ws, it_.playbook, it_.user],
    );
    await client.query("commit");
    await client.end();
    const grant = (user: string) =>
      run(
        named(twice),
        `insert into work.playbook_grant
           (workspace_id, playbook_id, principal_type, principal_id, level, granted_by)
         values ($1, $2, 'user', $3, 'view', $4)`,
        [it_.ws, it_.playbook, user, it_.user],
      );
    await grant(it_.user);
    await snapshot(first);
    await snapshot(second);
    // Since both backups: the view limit moved to someone else.
    await run(named(twice), "delete from work.playbook_grant where principal_id = $1", [it_.user]);
    await grant(it_.other);
  });

  afterAll(async () => {
    for (const name of [twice, `${twice}_restoring`, `${twice}_old`]) {
      await run(server, `drop database if exists ${name} with (force)`);
    }
  });

  it("warns of a playbook a removed person can still view", async () => {
    await target(first);
    expect(lines.join("\n")).toMatch(new RegExp(`warning: playbook ${it_.playbook} `));
  });

  it("refuses when no record of access can be used, and says which it left out", async () => {
    // Taken away after the first restore: only this database knows.
    await run(named(twice), "update core.api_token set revoked_at = now() where id = $1", [
      it_.token,
    ]);
    lines.length = 0;
    await expect(target(second)).rejects.toThrow(/no usable record of who has lost access/);
    expect(lines.join("\n")).toMatch(/not used for access: the database being replaced/);
    expect(await revoked()).toBe(true);
  });

  it("does not count a record from an earlier release or another install", async () => {
    const current = (await exportLedger(named(twice))) as Ledger;
    const { access: record, ...legacy } = current;
    lines.length = 0;
    await expect(target(second, { ledger: legacy })).rejects.toThrow(/no usable record/);
    expect(lines.join("\n")).toMatch(/--ledger file.*earlier release/);
    const elsewhere = { ...current, access: { ...record, workspaces: [randomUUID()] } } as Ledger;
    lines.length = 0;
    await expect(target(second, { ledger: elsewhere })).rejects.toThrow(/no usable record/);
    expect(lines.join("\n")).toMatch(/--ledger file.*another install/);
  });

  it("replaces nothing when the record can't be kept", async () => {
    await expect(
      target(second, {
        acceptUnreplayedAccess: true,
        keepRecord: async () => {
          throw new Error("the disk is full");
        },
      }),
    ).rejects.toThrow(/disk is full/);
    expect(await revoked()).toBe(true);
  });

  it("names a stale record even when it goes ahead, once told to", async () => {
    const stale = { exported_at: "2000-01-01T00:00:00.000Z", entries: [] };
    lines.length = 0;
    held.length = 0;
    await target(second, {
      ledger: { ...stale, access: (await exportLedger(named(twice)))?.access } as Ledger,
      acceptUnreplayedAccess: true,
    });
    expect(lines.join("\n")).toMatch(/--ledger file.*before this backup/);
    // The database that was dropped is the only one that knew the token was revoked.
    expect(await revoked()).toBe(false);
    expect(held).toHaveLength(1);
    expect(held[0]?.access?.live_tokens).not.toContain(it_.token);
  });

  it("needs telling when an older record is usable but the live one is not", async () => {
    const current = (await exportLedger(named(twice))) as Ledger;
    // As exported after this backup and before the earlier restore.
    const older = { ...current, access: { ...current.access, restores: [] } } as Ledger;
    await expect(target(second, { ledger: older })).rejects.toThrow(/--accept-unreplayed-access/);
    lines.length = 0;
    await target(second, { ledger: older, acceptUnreplayedAccess: true });
    expect(lines.join("\n")).toMatch(/may be back/);
    const [last] = await run<{ replayed: boolean }>(
      named(twice),
      `select (details ->> 'access_replayed')::boolean as replayed from admin.audit_event
        where action = 'restore.completed' order by seq desc limit 1`,
    );
    // So a later restore does not take this database's record as complete.
    expect(last?.replayed).toBe(false);
  });

  it("keeps the record a restore interrupted during the swap left behind", async () => {
    await run(server, `alter database ${twice} rename to ${twice}_old`);
    held.length = 0;
    await target(second, { acceptUnreplayed: true, acceptUnreplayedAccess: true });
    expect(held.map((r) => r.access?.workspaces)).toContainEqual([it_.ws]);
  });
});

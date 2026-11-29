import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate } from "@legallabs/db";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { writeEvidencePack } from "./evidence.js";

const server = inject("databaseUrl");
const name = `ll_evidence_${randomUUID().slice(0, 8)}`;
const url = new URL(server);
url.pathname = `/${name}`;

async function run(on: string, sql: string, params: unknown[] = []) {
  const client = new pg.Client({ connectionString: on });
  await client.connect();
  try {
    return (await client.query(sql, params)).rows;
  } finally {
    await client.end();
  }
}

beforeAll(async () => {
  await run(server, `create database ${name}`);
  await migrate(url.toString());
  await run(
    url.toString(),
    "insert into core.workspace (slug, name, region) values ($1, $1, 'au')",
    ["ev"],
  );
});
afterAll(() => run(server, `drop database if exists ${name} with (force)`));

describe("the evidence pack (SEC-050)", () => {
  it("lists every item with its hash, says what is missing, and is audited", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "evidence-")), "pack");
    const manifest = await writeEvidencePack(url.toString(), dir);

    expect(manifest.items.map((i) => i.file).sort()).toEqual([
      "audit-chain.json",
      "data-flow.json",
      "identity.json",
      "retention.json",
      "row-level-security.json",
      "walls.json",
    ]);
    for (const item of manifest.items) {
      const bytes = readFileSync(join(dir, item.file));
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(item.sha256);
    }
    expect(manifest.not_included).toHaveProperty("image-signatures");
    const rls = JSON.parse(readFileSync(join(dir, "row-level-security.json"), "utf8"));
    expect(rls.tables.length).toBeGreaterThan(50);
    const events = await run(
      url.toString(),
      "select 1 from admin.audit_event where action = 'export.evidence_pack'",
    );
    expect(events).toHaveLength(1);
  });

  const chain = async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "evidence-")), "pack");
    await writeEvidencePack(url.toString(), dir);
    return JSON.parse(readFileSync(join(dir, "audit-chain.json"), "utf8"))[0].verification;
  };

  it("exports a connector's address without credentials or query (F-144)", async () => {
    const [ws] = await run(url.toString(), "select id from core.workspace");
    await run(
      url.toString(),
      `insert into admin.connector (workspace_id, name, url, auth_kind)
       values ($1, 'dms', 'https://svc:hunter2@dms.example.test:8443/mcp/v1?key=sk-secret#frag', 'none')`,
      [ws?.id],
    );
    const dir = join(mkdtempSync(join(tmpdir(), "evidence-")), "pack");
    await writeEvidencePack(url.toString(), dir);
    const text = readFileSync(join(dir, "data-flow.json"), "utf8");
    expect(JSON.parse(text).connectors[0].url).toBe("https://dms.example.test:8443/mcp/v1");
    expect(text).not.toMatch(/hunter2|sk-secret|frag|svc/);
  });

  it("reports a chain that no longer matches its anchors (F-143)", async () => {
    const [ws] = await run(url.toString(), "select id from core.workspace");
    expect((await chain()).ok).toBe(true);
    // As if the tail was cut and rewritten: the anchor remembers another hash.
    await run(
      url.toString(),
      `insert into admin.audit_anchor (workspace_id, day, last_seq, last_hash, storage_key)
       values ($1, current_date - 1, 1, sha256('another history'), 'k')`,
      [ws?.id],
    );
    expect(await chain()).toMatchObject({ ok: false, seq: 1 });
  });
});

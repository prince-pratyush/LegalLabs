import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type AuditAnchor, readAuditChain, verifyAuditChain } from "@legallabs/db";
import pg from "pg";

// The evidence pack (SEC-050, 06-security 12.4): what an install can show about itself, read as
// the database owner. Names, secrets and content are left out; what it can't show is listed in
// the manifest with the reason, so a gap is never mistaken for a pass.

const SCHEMAS =
  "('core','admin','content','work','retention','library','memory','knowledge','notify','scim','apps')";

const QUERIES: Record<string, Record<string, string>> = {
  "row-level-security": {
    tables: `select n.nspname as schema, c.relname as table, c.relrowsecurity as enabled,
                    c.relforcerowsecurity as forced,
                    (select count(*)::int from pg_policy p where p.polrelid = c.oid) as policies
               from pg_class c join pg_namespace n on n.oid = c.relnamespace
              where c.relkind in ('r', 'p') and not c.relispartition and n.nspname in ${SCHEMAS}
              order by 1, 2`,
  },
  "data-flow": {
    models: `select workspace_id, provider, model, enabled, region, zdr,
                    byok_secret_ref is not null as own_key, endpoint_url
               from admin.model_config order by 1, 2, 3`,
    model_rules: "select workspace_id, zdr_only, region_only from admin.model_policy",
    connectors: "select workspace_id, name, url, status, trust_tier from admin.connector",
  },
  retention: {
    policies:
      "select workspace_id, scope, scope_id, hours, basis, updated_at from retention.policy",
    legal_holds: "select workspace_id, object_type, object_id, set_at from retention.hold",
    deletion_jobs_90_days: `select to_jsonb(j) - 'workspace_id' as job from retention.deletion_job j
                             where to_jsonb(j) ->> 'created_at' > (now() - interval '90 days')::text`,
  },
  walls: {
    walls: `select workspace_id, effect, provider, count(*)::int as walls, max(synced_at) as synced
              from core.wall group by 1, 2, 3`,
    events_90_days: `select workspace_id, action, count(*)::int as events from admin.audit_event
                      where action like 'wall.%' and at > now() - interval '90 days' group by 1, 2`,
  },
  identity: {
    single_sign_on: `select workspace_id, issuer, enabled, link_by_email, require_mfa_claim
                       from core.oidc_provider`,
    second_factors: `select 'totp' as kind, count(distinct user_id)::int as people from core.mfa_totp
                     union all select 'passkey', count(distinct user_id)::int from core.mfa_passkey`,
    scim_deprovisioning: `select workspace_id, count(*)::int as events from scim.deprovision_event
                           group by 1`,
  },
};

const NOT_INCLUDED: Record<string, string> = {
  "software-bill-of-materials": "Not produced by this release. CI checks dependency licences.",
  "image-signatures": "Images are built on the server and are not signed.",
  "vulnerability-scan-summary": "Run in CI (pnpm audit); not stored with the install.",
  "egress-allow-list": "No egress allow-list is built.",
  "injection-regression-result": "Run in CI; not stored with the install.",
  "deprovisioning-latency": "Latency percentiles are not measured.",
};

// An address can carry a password, a key or a token: only its origin and path leave the install.
function bare(address: unknown) {
  if (typeof address !== "string") return address;
  if (!URL.canParse(address)) return "unreadable";
  const { origin, pathname } = new URL(address);
  return `${origin}${pathname}`;
}

function withoutSecrets(row: Record<string, unknown>) {
  const safe = { ...row };
  for (const column of ["url", "endpoint_url"]) {
    if (column in safe) safe[column] = bare(safe[column]);
  }
  return safe;
}

export interface EvidenceManifest {
  generated_at: string;
  items: { file: string; sha256: string }[];
  not_included: Record<string, string>;
}

/** Writes the pack into `dir` and records `export.evidence_pack` in every workspace. */
export async function writeEvidencePack(
  databaseUrl: string,
  dir: string,
): Promise<EvidenceManifest> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const items: EvidenceManifest["items"] = [];
  const write = (name: string, value: unknown) => {
    const text = `${JSON.stringify(value, null, 2)}\n`;
    writeFileSync(join(dir, name), text, { mode: 0o600 });
    items.push({ file: name, sha256: createHash("sha256").update(text).digest("hex") });
  };
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    for (const [name, parts] of Object.entries(QUERIES)) {
      const found: Record<string, unknown[]> = {};
      for (const [part, sql] of Object.entries(parts)) {
        found[part] = (await client.query(sql)).rows.map(withoutSecrets);
      }
      write(`${name}.json`, found);
    }
    const workspaces = (await client.query<{ id: string }>("select id from core.workspace")).rows;
    const chains = [];
    for (const { id } of workspaces) {
      // A chain cut short or rewritten still links up; only its anchors show it.
      const anchors = await client.query<AuditAnchor & { anchor: unknown }>(
        `select a.workspace_id, a.day::text as day, a.last_seq::float8 as last_seq,
                encode(a.last_hash, 'hex') as last_hash, to_jsonb(a) as anchor
           from admin.audit_anchor a where a.workspace_id = $1 order by a.day`,
        [id],
      );
      chains.push({
        workspace_id: id,
        verification: verifyAuditChain(await readAuditChain(client, id), anchors.rows),
        anchors: anchors.rows.map((r) => r.anchor),
      });
    }
    write("audit-chain.json", chains);
    for (const { id } of workspaces) {
      await client.query("begin");
      await client.query("select set_config('app.workspace_id', $1, true)", [id]);
      await client.query(
        "select admin.append_audit_event('export.evidence_pack', 'system', null, null, null, $1)",
        [JSON.stringify({ files: items.length })],
      );
      await client.query("commit");
    }
  } finally {
    await client.end();
  }
  const manifest = {
    generated_at: new Date().toISOString(),
    items,
    not_included: NOT_INCLUDED,
  };
  writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, {
    mode: 0o600,
  });
  return manifest;
}

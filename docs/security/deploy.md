# Deployment bundle: security notes

The one-server bundle in `infra/compose`. See the [install guide](../deploy/install.md).

## Findings (F-109 onwards)

Found by a review of the bundle before it was merged.

| ID    | Severity | Area           | Finding                                                                                                                                                  | Status                                                                                                                                                                                                                                   |
| ----- | -------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F-109 | High     | Restore        | A restore that failed part-way had already dropped the database holding the record of later deletions, so trying again could bring deleted data back     | Fixed: databases are restored beside the live ones and renamed into place at the end; meanwhile the live one is marked and the API and worker refuse to start on it (`api/deploy/backup.test.ts`)                                        |
| F-110 | Medium   | Backup keys    | `backup keys` failed without `.env`, the one case it exists for, and the guide put the passphrase in shell history                                       | Fixed: it runs with plain Docker and no network, and asks for the passphrase without echoing it; CI runs it with `.env` moved away                                                                                                       |
| F-111 | Low      | Object store   | SeaweedFS's master, volume server and filer, which take requests without credentials, listened on the container network                                  | Fixed: they listen on loopback; only the S3 port, which requires a signature, listens on the network. CI connects to each from the API container                                                                                         |
| F-112 | Low      | Containers     | The proxy, object store and backup tool ran as root, and no container was barred from gaining privileges                                                 | Fixed: they run as their own users, every container has `no-new-privileges`, and those that need no capabilities drop all of them (`api/deploy/compose.test.ts`). Postgres, Temporal and ClamAV keep the image defaults for capabilities |
| F-113 | Low      | Restore        | Files added after the backup point stayed in the object store with nothing naming them, unmentioned                                                      | Fixed: a restore lists them as `unreferenced`; removing them is left to the operator                                                                                                                                                     |
| F-114 | Low      | Client address | Without IPv6 on the Docker network, every IPv6 client could appear as the gateway's one address to rate limits, network restrictions and the audit trail | Fixed: the proxy publishes on IPv4 only and the guide says to publish no AAAA record                                                                                                                                                     |

## Left open

- The S3 gateway's gRPC port (18333) also listens on the network beside the S3 port. Only the
  API, worker, bootstrap and backup containers share that network with it.
- Containers talk to each other without TLS.

## Access replay on restore (F-128 to F-135)

A restore applies again the access taken away since the backup point. A separate review blocked
the first version; these were fixed before merge:

| ID    | Severity | Finding                                                                      | Status                                               |
| ----- | -------- | ---------------------------------------------------------------------------- | ---------------------------------------------------- |
| F-128 | Critical | Share levels were ranked wrongly, so a restore could raise a grant           | Fixed: the database's own ranking                    |
| F-129 | Critical | Roles were copied from the record, promotions included                       | Fixed: a role only moves down, else is removed       |
| F-130 | High     | Removing a playbook's last view limit opened it to everyone                  | Fixed: the last one is kept                          |
| F-131 | High     | Space resources, matter restrictions, parties and role mappings not replayed | Fixed                                                |
| F-132 | High     | Rotated tokens, expiring shares and pending invitations came back            | Fixed                                                |
| F-133 | High     | A database restored since the backup could remove everything added between   | Fixed: not used for access; the supplied record wins |
| F-134 | Medium   | `*` permissions, region rules, wall providers and group walls mishandled     | Fixed                                                |
| F-135 | Medium   | The replaced restore still brought back sign-in links                        | Fixed                                                |

A second review of those fixes found more, also fixed before merge: party access levels could be
raised or could abort the restore (F-136, Critical); a stale supplied record replaced a newer one
(F-137, High); and, at Medium or Low, the restore history was not carried in the record, matters
or workspaces could be left unreachable without a warning, a newer role stripped a person's role,
a removed playbook group could be kept, and sign-in links, party connections, expiry precision and
invitations were mishandled (F-138).

What is not replayed is listed in [backup.md](../deploy/backup.md).

## Restore, evidence pack and SCIM (F-142 to F-146)

| ID    | Severity | Area          | Finding                                                                                                                                                                                                                                                              | Status                                                                                                                                                                                                                                                                          |
| ----- | -------- | ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F-142 | Medium   | Restore       | Restoring a backup taken before an earlier restore dropped the live access record as incomplete, so removed users, walls and tokens came back with only a warning, and then dropped the database holding it. A stale or older-format `--ledger` was ignored silently | Fixed: refused without a usable access record, or when the live record is left out, unless `--accept-unreplayed-access`; every record left out is named; the replaced database's record is sealed to `replaced-….tar.gpg` before anything changes (`api/deploy/backup.test.ts`) |
| F-143 | Medium   | Evidence pack | The audit chain was verified without anchors, so a consistent rewrite or truncation reported ok                                                                                                                                                                      | Fixed: the workspace's anchors are checked (`api/deploy/evidence.test.ts`)                                                                                                                                                                                                      |
| F-144 | Medium   | Evidence pack | Connector addresses were exported as stored, with any user, password, query or fragment                                                                                                                                                                              | Fixed: origin and path only, for connectors and model endpoints                                                                                                                                                                                                                 |
| F-145 | Medium   | SCIM          | `LEGALLABS_ALLOWED_IPS` also covered `/scim/v2`, so an identity provider outside it could not deprovision anyone                                                                                                                                                     | Fixed in part: answered from outside only when the workspace's own SCIM list admits the address; otherwise still refused; outside callers are rate limited; with a startup warning and [documentation](../identity/scim.md#behind-an-address-list) (`api/app.test.ts`)          |
| F-146 | Low      | Restore       | A view limit kept so that a playbook is not opened to everyone could leave a removed person able to view it, without saying so                                                                                                                                       | Fixed: the restore warns with the playbook id                                                                                                                                                                                                                                   |

Left open:

- The anchors checked by the evidence pack are the database's own. Someone with owner rights who
  rewrites both is only caught by comparing with the copies under `audit-anchors/`, which the
  pack does not read, and which prove something only in a bucket with Object Lock.
- A restore accepted with `--accept-unreplayed-access` while the live record can't be used does
  not replay what was removed after the supplied record. The live record is named and kept for
  checking by hand.
- A workspace with no SCIM list, on an install with `LEGALLABS_ALLOWED_IPS`, still cannot be
  deprovisioned from outside it.
- A secret placed in an address's path is exported with the evidence pack.

# Backup and restore

A backup is one encrypted file holding the database (the app's and Temporal's), every stored
file, and your `.env` and `app.env`. It is encrypted with `LEGALLABS_BACKUP_PASSPHRASE`.
Run these in `infra/compose`.

CI rehearses the commands below: back up, delete a file, restore into a clean stack and check
that the file stayed deleted. It has not been rehearsed on a rented server or at real size.

## Back up

<!-- ci:backup -->
```bash
./legallabs backup create
```

Backups land in `infra/compose/backups`, and those older than `LEGALLABS_BACKUP_KEEP_DAYS`
(35) are removed. **Copy them off the server**: a backup on the same disk is lost with it.
Keep them at least as long as your longest retention period.

To run it every night, add to your crontab:

```text
15 2 * * * /path/to/LegalLabs/infra/compose/legallabs backup create >> /var/log/legallabs-backup.log 2>&1
```

## Keep the record of deletions

A restored backup must not bring back what was deleted after it was taken. The record of what
was deleted, and who could get in (ids, roles and permissions; no names or content), lives in the database, so a lost server takes
it along. Export it often, and copy it off the server too:

<!-- ci:ledger -->
```bash
./legallabs backup ledger
```

An hourly cron job is reasonable. Deletions made after your last copy of the record cannot be
replayed if the server is lost.

## Check a backup

<!-- ci:verify -->
```bash
./legallabs backup verify "$BACKUP"
```

It restores into a scratch database, checks row counts, the checksum of every file, that each
document's file is there and that the audit trail's hash chains are unbroken, then drops the
scratch database. `BACKUP` is a file such as `backups/legallabs-20261128T021500Z.tar.gpg`.
Run it after setting up, after each upgrade and at least monthly.

## Restore

On a new server, first install as in the [install guide](install.md) steps 1 and 3, **using
your saved copy of `.env`** instead of running `init-env.sh`, and the same version of the code
as the backup or newer. Then copy the backup and the newest record into `infra/compose/backups`.

On the same server, nothing needs preparing: the record is read from the database being
replaced.

<!-- ci:restore -->
```bash
./legallabs backup restore "$BACKUP" --ledger "$RECORD"
```

The restore stops the app, builds the restored databases beside the live ones, brings the
schema up to the code's version, **deletes again what the record says was deleted after the
backup** (SEC-030), signs everyone out, writes `restore.completed` to the audit trail, lists what
it deleted, renames the restored databases into place and only then starts the app. The server
needs disk for a second copy of the database.

If it fails, run the same command again: the database being replaced, and the record in it, are
untouched. Until a restore succeeds that database is marked and the API refuses to start on it.
Files put back before the failure may sit in the object store with nothing naming them. If you
decide not to restore after all, lift the mark:

```bash
docker compose exec -T postgres psql -U postgres -d postgres \
  -c 'alter database legallabs reset legallabs.restore'
```

Files added after the backup point are listed as `unreferenced`: nothing in the restored
database names them. They are left in the object store; remove them if your retention rules
require it.

Without a record it refuses. `--accept-unreplayed-deletions` restores anyway; deleted items
will come back, so tell whoever is responsible for retention.

It also refuses when no record can say who has lost access since the backup point. Each record
it leaves out is named, with the reason: it has no access record (an earlier release wrote it),
it is from another install, it was exported before the backup, or its database has since been
restored from an older backup or without access. `--accept-unreplayed-access` restores anyway;
accounts, walls, tokens and sharing removed since the backup point may then come back, so check
them before letting anyone in.

The flag is also needed when the database being replaced is this install but its record can't be
used, even with a usable `--ledger`: what was removed after that file was exported is known only
to the database being replaced. The restore then records `access_replayed` as false, so its own
record is not trusted for backups taken before it.

### The record of the database being replaced

Before it changes anything, a restore writes what the database being replaced (and one left by a
restore stopped part-way, if any) has on record to `backups/replaced-….tar.gpg`, used or not.
That database is dropped at the end, so this may be the only copy. These files are encrypted
like backups, are never removed automatically, and hold ids and permissions: delete them
yourself once you no longer need them. If the record can't be written, nothing is replaced.

### Restoring a backup older than your last restore

After a restore, the live database can't speak for backups taken before that restore and after
the one it restored. Give a record exported after the backup you want and before that restore,
such as a `deletions-….tar.gpg` or the `replaced-….tar.gpg` it wrote:

```text
./legallabs backup restore backups/<backup> --ledger backups/<record> --accept-unreplayed-access
```

Access removed after that restore is not in such a record. The newest `replaced-….tar.gpg`
holds who could get in just before this restore; remove again by hand what it no longer lists.
With no such record, only `--accept-unreplayed-access` restores it.

### If `.env` is lost

With the backup file in `infra/compose/backups` and the passphrase, this needs only Docker and
the code (it builds the tool image if it has to). It asks for the passphrase without echoing it:

<!-- ci:keys -->
```bash
./legallabs backup keys "$BACKUP"
```

The settings and keys are written to a new `backups/keys-…` folder. Move `.env` and `app.env`
into `infra/compose` and delete the folder.

## What a restore replays

From the record (or the database being replaced), a restore applies again what was taken away
after the backup point. It only narrows access, never grants it:

- deletion of vaults, folders, documents, threads and review tables;
- accounts suspended or removed; roles lowered (a role that cannot be shown to be no wider is
  removed and must be given again); permissions, group memberships and group role mappings
  removed; single sign-on links removed;
- sharing, playbook and Space access removed, lowered or shortened; Space parties removed; API
  tokens revoked or shortened; guests closed;
- ethical walls added (also named person by person), wall exceptions removed, matters made more
  restrictive; legal holds placed;
- "zero data retention only", a first region rule, and matter model denials.

Every pending invitation, to a user or a guest, is withdrawn: send it again.

Access is taken from the record you give with `--ledger` and from the database being replaced,
both when both are usable. A record says who could get in at the moment it was exported; one
that can't be used is named (see above). With two records, anything removed when the older one was
exported and given back later is taken away again: give it again. The restore warns about matters left listing nobody, workspaces
left without a full administrator, and playbooks where a view limit was kept that may let
someone removed since still view them (by playbook id).

## What a restore does not replay

Check by hand, from your records, anything else changed after the backup point:

- passwords changed and second factors removed (the earlier ones work again);
- single sign-on, connector, per-person tool blocks and model settings, other than those above;
- a changed region rule, and roles hidden from the model selector;
- owners changed, and items moved under a different matter;
- playbooks unpublished, and the last view limit on a playbook (it is kept rather than opening
  the playbook to everyone);
- deleted memories, library items, drafts' earlier versions, agents, playbooks and Spaces;
- legal holds released since (they are in force again).

Scheduled work held by Temporal returns to the backup point and may run again. Audit anchors
written after the backup point will not match the restored chain; that is expected.

## Limits

- The database is dumped, not streamed: you lose what was written since the last backup.
  Continuous WAL archiving (06-security 5.9) is not set up.
- Backups are staged inside a container before encryption, so the Docker disk needs room for
  about twice the data.

# Administrator guide

For the person who runs a LegalLabs workspace. Installing the server is in
[docs/deploy/install.md](../deploy/install.md); backups are in
[docs/deploy/backup.md](../deploy/backup.md).

Admin screens are listed in the sidebar under Admin and in the command palette.

## First week, in order

1. **Users and groups.** Invite people and give each a role. Without a mail server the invitation
   link is shown once to you: pass it on yourself. Suspending an account ends its sessions.
2. **Second factor.** Administrators are asked for an authenticator app or passkey. Keep the
   recovery codes somewhere other than the server.
3. **Single sign-on** (optional). Add the identity provider. A person's first single sign-on needs
   email linking turned on.
4. **Models and connectors.** Decide which models may be used before anyone puts client material
   in (see below).
5. **Matters & Walls.** Add or import matters and set ethical walls. Decide whether a matter is
   required for every question.
6. **Retention and legal holds.** Set how long threads and files are kept, and place any holds.
7. **Backups.** Schedule them, copy them off the server and do one practice restore.

## Models

- Until you configure any model, the install's models are usable. Once you configure one, a model
  works only if it is enabled and listed for the person's role or for them.
- **Zero data retention** and **region** apply to every model call. A hosted model counts as zero
  retention only after you declare it, and you should declare it only if you hold that agreement
  with the provider.
- If no model qualifies, work is refused with a message naming these settings.
- Search embedding and reranking use the servers named in the install settings, not these
  controls. Keep those inside your own rules.
- A matter can deny providers or models for its own material.

## Matters and walls

- A wall hides a matter and its material from the people it names. It is enforced in the database,
  not only on screen.
- "Require a matter" refuses new questions without one.
- Walls can be imported from CSV. A preview shows what will change before you apply it. No direct
  sync with a conflicts system is built.

## Retention and holds

- Policies delete by age. Deleted items go to a recycle bin first.
- A legal hold stops deletion until released.
- A restore applies later deletions and access removals again; read what it does not replay
  before you let people back in.

## Records and review

- **Command Center** shows use and cost.
- The audit log is a hash chain. It can be filtered and exported through the API, and checked
  from the server with `./legallabs audit verify`.

## When someone leaves

Suspend or remove the account in Users and groups, revoke any API tokens they created, and check
Spaces shared with outside people.

## Not built

Role editing, password reset by the user, SAML setup screens, and direct sync with conflicts or
document management systems for walls. Plan around these.

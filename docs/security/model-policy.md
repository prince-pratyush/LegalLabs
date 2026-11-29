# Matter model policy (F-92 to F-97)

Kept apart from `evidence.md` while the Slack intake change, which also edits that file, is open.
It replaces the paragraph there that begins "Not applying a matter's model policy yet", and takes
the next number after that change's F-88 to F-91.

| ID   | Severity | Area         | Finding                                                                                                                                                                                                            | Status                                                                |
| ---- | -------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| F-92 | Medium   | Model policy | A matter's denied providers and models were not applied to playbook and contract reviews and their redrafts, review-table cells and column generation, workflow model steps, agent building or playbook generation | Fixed: they leave them out, and the work is refused when none is left |

Found by a security review of that change before it was merged.

| ID   | Severity | Area             | Finding                                                                                                | Status                                                                                                             |
| ---- | -------- | ---------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| F-93 | Medium   | Review redrafts  | Re-runs, alternates and revisions dropped the matter of the thread the review was asked in             | Fixed: the review's thread counts (`api/reviews/reviews.test.ts`)                                                  |
| F-94 | Low      | Review redrafts  | The review did not keep which background files it was given, so their matters were dropped afterwards  | Fixed: kept on the review and never returned by the API. Reviews made before this change did not record them       |
| F-95 | Medium   | Model policy     | A matter or file the caller could not see counted as having no policy                                  | Fixed: the call is refused when an id, or the matter behind it, can't be seen (`api/matters/model-policy.test.ts`) |
| F-96 | Medium   | Agent runs       | Only the run's own matter counted, so a run outside any matter sent a matter's files to a denied model | Fixed: the files each turn is shown, and those of earlier turns, count (`api/agents/run-policy.test.ts`)           |
| F-97 | Low      | Workflow history | Drafting and table selection did not record what they read, so later steps lost those files' matters   | Fixed: recorded on the step (`workflows/handler.test.ts`)                                                          |

Every one of these, and the thread, agent and fact extraction calls that already applied the
policy, now asks `api/matters/model-policy.ts`. The matters that count are those of everything the
call draws on: documents, threads, review tables and their rows, and Spaces. It is read when the
work is asked for and again when it runs. Nothing is allowed when something named can't be seen,
so work over a file that has since been binned, walled or unshared is refused.

A workflow step also answers for the files and tables of the run's earlier steps, since its prompt
may quote what they produced.

Tests: `api/reviews/reviews.test.ts`, `api/playbooks/playbooks.test.ts`,
`api/tables/model-policy.test.ts`, `api/workflows/model-policy.test.ts`,
`api/agents/builder-policy.test.ts`.

## Not covered

These are about a matter's policy. The workspace's own settings, below, apply to all of the
calls here.

- Intake classification (`api/intake/classify.ts`): a request that has a message to read arrives by
  mail and has no matter. One typed in by staff may name a matter, but has no message, so no model
  reads it. A change that lets a request with a message hold a matter must apply the policy.
- The Word pane's proofread and translate: the pane sends paragraphs with no document or matter, so
  there is no policy to read.
- A file with no matter, including copies the Word pane uploads.
- Review tables: a row whose file the caller can't see is left out of the work, and of its policy.
- Text a person types or pastes into a prompt, whatever matter it came from.
- Horizon scanning reads public sources; memory and style derivation read the person's own samples
  and answers.
- Search embedding and reranking do not go through the model gateway.

## Workspace model settings

The model gateway reads them on every call and applies them before any provider is reached, with
the matter policy on top, so the strictest wins. The app builds its gateway in one place
(`api/admin-models/gateway.ts`; a test fails if anything else builds one), and every call must say
which workspace and which person it is for.

| ID    | Severity | Area         | Finding                                                                                                                                          | Status                                                                                                              |
| ----- | -------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| F-105 | High     | Model policy | The model allow-list, "zero data retention only" and region settings were saved and filtered a list, but no model call used them                 | Fixed: applied by the gateway to every call and stream (`api/admin-models/gateway.test.ts`)                         |
| F-106 | Medium   | Model policy | Models from a hosted provider were listed as zero data retention before anyone had said so                                                       | Fixed with F-107: only local models are until an admin declares it                                                  |
| F-107 | Medium   | Model policy | Rows saved by earlier code kept hosted models marked zero data retention, so "zero data retention only" still allowed models nobody had declared | Fixed: migration 0297 clears the mark on hosted models, to be declared again (`db/test/model-zdr-reattest.test.ts`) |
| F-108 | Low      | Logging      | A failure to read the settings was refused without its cause being logged                                                                        | Fixed: the error code and workspace id are logged (`api/admin-models/gateway.test.ts`)                              |

### Decisions

- **Allow-list.** In force once an admin has configured any model (any stored row, including one
  made by setting a key or a flag). From then a model must be enabled and listed for the person's
  role or for them. Before that, the install's models are usable, so a new deployment still works.
- **No person.** Work nobody is behind (intake classification) may use a model that is enabled and
  listed for at least one role or user.
- **Zero data retention and region** apply whether or not any model is configured. A model's region
  is `local` for Ollama and `unspecified` otherwise until an admin sets it, so a region setting
  leaves out every model not labelled with that region.
- **Fail closed.** If the settings can't be read, or the workspace can't be found, no model is
  called. If none qualifies the work is refused with a message naming the settings.
- **When.** Read on each call, so a change also stops work already running. This is stricter than
  ADM-005's "running runs continue with the model they started with".

### Not covered

- Search embedding and reranking do not go through the gateway and are not checked. The only
  adapters are for a TEI or Ollama server the deployer runs and names in the environment
  (`packages/embed`); the deployer must keep it inside the zero retention and region rules.
- "Disable the model selector" hides the list; the per-task default model is not used for routing.
- The workspace's own region is not matched against model regions (06 §6.3), and there are no
  expiring zero retention exceptions (SEC-033) or refusal audit events.
- The eval harness has no workspace and applies no settings.

## Workspace keys and local endpoints (F-115 to F-122)

A model with its own stored key is called with that key and never falls back to the install's key
for that model. A local endpoint is an extra route the allow-list, zero retention, region and
matter policies all govern. Found by a separate review before merge:

| ID    | Severity | Area    | Finding                                                                                         | Status                                                                                                            |
| ----- | -------- | ------- | ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| F-115 | High     | Keys    | A hosted model's row could be given an endpoint address and tested, sending its saved key there | Fixed: only local models have an address; only they are tested (`api/admin-models/admin-models.test.ts`)          |
| F-116 | Medium   | Network | The refused-address check resolved the name separately from the connection, so DNS could differ | Fixed: checked on the connection's own lookup; NAT64 metadata refused (`api/admin-models/endpoint-fetch.test.ts`) |
| F-117 | Medium   | Privacy | The list of models a person may use returned endpoint addresses and key references              | Fixed: both removed                                                                                               |
| F-118 | Low      | Logging | An address with a password in it was echoed by the connection test                              | Fixed: such addresses are refused and the test gives a fixed message                                              |
| F-119 | Low      | Network | A query or fragment let the address choose any path on a reachable service                      | Fixed: refused                                                                                                    |
| F-120 | Low      | Matter  | A matter's deny list was a list of ids made once, missing a model added during a run            | Fixed: the rules themselves reach the gateway                                                                     |
| F-121 | Low      | Keys    | A key set while an address was changing could follow the new address                            | Fixed: changes to one model take a lock                                                                           |
| F-122 | Low      | Limits  | An endpoint's response had no size limit                                                        | Fixed: 16 MB                                                                                                      |

A second review of those fixes found more, all fixed before merge
(`api/admin-models/endpoint-fetch.test.ts`):

| ID    | Severity | Area         | Finding                                                                                                      | Status                      |
| ----- | -------- | ------------ | ------------------------------------------------------------------------------------------------------------ | --------------------------- |
| F-123 | High     | Availability | An endpoint answering an impossible status ended the process                                                 | Fixed: refused              |
| F-124 | High     | Availability | A cut off 205 answer ended the process                                                                       | Fixed: the error is handled |
| F-125 | Medium   | Availability | A protocol upgrade left the call waiting for ever                                                            | Fixed: refused              |
| F-126 | Low      | Network      | Some cloud metadata addresses were not refused, and compressed answers were passed on unread                 | Fixed                       |
| F-127 | Low      | Keys         | Removing a key while another was being set left a sealed key behind; an uppercase scheme gave a server error | Fixed                       |

Accepted:

- A workspace administrator can point an endpoint at any private or loopback address the server
  reaches and send it a POST ending in `/chat/completions`. Self-hosted models need private
  addresses; the server operator should treat workspace administrators accordingly.
- Prompts are sized for the install's models. A local model with a small window is skipped when a
  prompt clearly overflows it, and its estimate is rough.
- Local models can't be pinned to a workflow block or a review table column.
- Embeddings and reranking still use the install's settings only.

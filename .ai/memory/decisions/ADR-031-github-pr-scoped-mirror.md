# ADR-031: GitHub pull-request scoped mirror

**Status:** Accepted (revised 2026-10-03, 2026-10-13, 2026-10-25, 2026-11-26, 2026-11-29, 2026-12-13, 2026-12-22, 2026-12-29) (sync repository and scope file superseded by [ADR-050](ADR-050-workspace-sources-config-file.md)) | **Date:** 2026-09-16 | **Tags:** connectors, github, git, graph, ingestion, workspaces

## Revision (2026-12-29): the same rule for each connector, and a repair

The revision of 2026-12-22 covers the GitHub pull request and issue mirrors
only. The writes of the other connectors still went to the merge model, so
they could get conflict markers. A file that got markers before 2026-12-22
stayed damaged until its item changed on GitHub, and a merged pull request
seldom changes. A person had to repair the file
([CTX-1104](https://linear.app/ctxpipe/issue/CTX-1104)).

- **Scope:** each write with a `mirror`: GitHub, Linear, Notion, Slack,
  Confluence, PagerDuty, Buildkite and Plain, and the cleanup of removed
  sources. No mirror write goes to the merge model. User writes, ingestion and
  host jobs keep their path.
- **Rule** (`domain/workspaces/mirror-order.ts`): rules 1, 3 and 6 of the
  revision of 2026-12-22 apply to each connector. The time of a file is its
  `documentTimes` update time (CTX-1710), and for a Slack thread its full
  `latest` ts. A source sync first reads the paths of the Workspace, then the
  provider. A file that another writer removes between the two stays removed.
- **No known order:** a GitHub pull request or issue write stops, as before.
  A write of another connector does not stop: the incoming file replaces a
  damaged file and a file with no time, a render with no time replaces the
  file, and a delete deletes. Assets and the `table.csv` of a Notion database
  have no time, and many writes change them, so a stop would lose the other
  items of the write. The daily sync of a source writes each file that differs
  from its source.
- **A burst:** the merge child keeps its lease and its backoff (ADR-047), so
  each write of a burst lands. A replay with no wait lost writes in the first
  attempt (#567, reverted by #568).
- **Damage** (`hasMergeDamage`): a file is damaged when its front matter has a
  conflict with the two labels of ctxpipe (`<<<<<<< default branch` and
  `>>>>>>> ctxpipe write (the merge model gave no answer; …)`). This replaces
  the label test of the revision of 2026-12-22, for the order rule and for the
  repair. Two versions of an item differ in their update time, so the first
  conflict is in the front matter. Text of a provider cannot make a file look
  damaged, because the front matter quotes or indents each value.
- **Repair** (workflow `github-mirror-repair`): after a hydrate reads a new
  commit, it starts one run for each repository that has damaged pull request
  or issue files. The run reads each item from GitHub again, and rule 4 then
  replaces the file. An item that GitHub does not have does not stop the
  other items. The other connectors need no repair: their daily sync writes
  the damaged file again.
- **Limits of a repair:** a path in the Workspace repository is text that a
  person can choose. Thus the file name must be exact, and only the
  repository of an `ok` GitHub source starts a run. A run has at most 20
  items, and the idempotency key names the repository, so one push cannot
  fill the queue that all organizations share. The other files wait for a
  hydrate after 24 hours. Each read uses the connection of the source, and
  each attempt of a read checks the source again.
- **A workflow of its own:** a flag on the two sync workflows is not safe
  during a release, because a worker of the earlier release ignores the flag
  and reads GitHub without the check. That worker does not know the new name,
  so it gives the run back.
- **Known limits:** a repair needs a new commit in the Workspace repository.
  A Slack thread and a connector with its earlier binding have no daily sync,
  so a damaged file of theirs stays until the next capture or event.

## Revision (2026-12-22): a mirror file keeps the newest provider render

Two syncs of one pull request or issue can overlap: each event of an item
starts its own run. The write that lost the push race went to the semantic
merge (ADR-047), and the merge model could then replace the file with any
text, delete it, or leave conflict markers. Git's auto-merge could mix two
renders, and a sync that wrote again on a moved tip could write an older
render over a newer one. The sync still reported success. Decision of the
CTO (2026-12-22): fix this for the pull request and issue mirrors only.

- **Scope:** each connector mirror write with `mirror: { provider:
  "github", gitUrl }`. Its paths are all under `github/`. A Workspace
  sources write with provider `github` (a source cleanup with
  `removedTargets`), other connectors, user writes, ingestion and host jobs
  keep their current path.
- **One whole file:** each path keeps the file on the tip or the incoming
  render or delete, byte for byte. No model and no Git text merge change a
  mirror file. The merge child keeps its lease and its backoff (ADR-047), so
  a burst of writes still merges one at a time.
- **Rule** (`domain/workspaces/mirror-order.ts`). B is the file at the
  revision that the run read before it asked GitHub; in the merge child it is
  the parent's revision. T is the file on the tip. The time of a file is its
  front matter `updatedAt`. T has no time when its front matter does not
  parse, or when it has the conflict label of a merge with no model answer
  (`>>>>>>> ctxpipe write`). Other conflict markers are text that a person
  wrote on GitHub.
  1. A render equal to T, byte for byte, changes nothing. A delete of an
     absent T changes nothing.
  2. A delete (GitHub has no issue at that number) removes T when T equals B.
     When another write changed T after B, the order is not known.
  3. A render over an absent T: write it when B is absent too (a new item).
     When B exists, another write removed the file (a deletion, a cleanup,
     an unlink, a rename, a person): it stays removed.
  4. T has no time: the incoming render replaces T when T equals B (this
     repairs a damaged file). Else the order is not known.
  5. T has a time and the incoming render has none: the write stops.
  6. Both have a time: the newer one wins. On equal times, the incoming
     render (a restamp of `sources`, a new renderer) replaces T only when T
     equals B. Else T stays: it is a render of the same provider version.
- **Stop:** when the order is not known, or a render with no time would
  replace a file with a time, the write stops. Nothing changes, the write
  job is `failed` with a reason that names the paths and the cause, the
  merge lease is free at once, and the run fails. The next sync of the item
  writes it again.
- **Where:** the `prepare-commit` step of the mirror (also the write on a
  moved tip after a no-op check; its acquire step is `acquire-revision-v4`,
  because it also reads B) and the `prepare-merge-commit` step of the merge
  child.
- **Known limits:** one stopped path stops the whole write,
  also the other items of a backfill page. A provider change that does not
  move `updatedAt` keeps the tip render until the next event of the item.
  Files that an earlier merge damaged stay until the next sync of their item.

## Revision (2026-12-13): a bot comment keeps only its signal

The mirror kept each bot comment in full, and ingest embeds all of it. In one
public org, the bundle-size tables of one bot were 177 MB of the 193 MB of all
pull request text. Decision of the CTO (2026-12-13,
[CTX-2134](https://linear.app/ctxpipe/issue/CTX-2134)): summarize a bot
comment. Do not skip it, and do not cut it to its first lines.

- **Deterministic pass first:** it works on the structure of a comment, not on
  the name of the bot. It keeps failures, large changes, findings and
  releases. The other table rows become one count, and hidden markup and bot
  help go. It calls no model, because a model that reads all of this text costs
  more than its embedding.
- **A model for the rest:** a comment that is still longer than 4,000 bytes
  gets a summary of the fast model tier, from at most 16,000 bytes of input.
  With no model, or when the call fails, the result of the first pass stays in
  full. The model never stops the mirror.
- **The mirror file is the cache:** `botSummaries` in the front matter holds
  each summary by the hash of the full comment. The next sync reuses it when
  the hash is the same. A sync never reads a summary back from the body,
  because a person can write there. There is no table for it. Each Workspace
  has its own mirror, so two Workspaces that link one repository each make the
  summary one time.
- **The original:** each shorter comment ends with a link to the comment on
  GitHub. The text of a person never changes.
- **Earlier mirrors:** a file gets the new form at the next sync of its pull
  request. There is no backfill.

## Revision (2026-11-29): a repository rename moves the mirrors

The mirror folders stay named by the lowercase `owner/repo` of GitHub. A
folder keyed by the repository id was rejected (CTO, 2026-11-29). When a
linked repository is renamed or moved to another owner on GitHub, ctxpipe
moves its mirrors to the new name:

- **Trigger:** the `repository` webhook with the action `renamed` or
  `transferred`. The fan-out finds each Workspace of the installation's orgs
  whose linked repositories hold the old name. GitHub must confirm the
  rename (ADR-050, revision 2026-11-29, decision 3). Then one
  `github_repository_rename` host write job starts for each Workspace. Its
  plan asks GitHub again, and renames to the current name.
- **One commit:** the job moves `github/pulls/<old>/` and
  `github/issues/<old>/` to the new name, and changes the `repository` value
  of the source file of the repository (ADR-050, revision 2026-11-29), in one
  direct host commit through the write broker. Thus the scope check
  (`assertConnectorMirrorScope`) and the fan-out match the new name together.
  A moved file gets the new `repository` and `url` in its front matter, so
  that its change edges target the repository under its new name.
- **Case:** the match of the old folder ignores case, so a mixed-case folder
  from before 2026-10-20 moves too.
- **Merge:** when the new folder already has a file with the same name (the
  same pull request or issue), the copy with the later `updatedAt` stays. On a
  tie, the copy in the new folder stays.
- **No new backfill:** the projection reads the rename from the job row. The
  link keeps its pin, so hydrate starts no backfill for the new name, and the
  unlink retraction does not run for the old name.
- **Before hydrate:** the fan-out of the mirror webhooks also finds a
  Workspace whose rename job made a commit that hydrate did not project yet.
  The fan-out of a second rename also finds a Workspace whose first rename
  job did not run yet. The job of the second rename then matches each earlier
  name, and its job row keeps each of them.
- **Idempotent:** the job plans on the tree that it pushes on. When no source
  file of the Workspace names the old repository, the job changes nothing. A
  repeated or late webhook is thus a no-op.
- **One listing:** the job uses the mirror path listing
  (`github-mirror-paths.ts`), the same as the unlink retraction and the
  cleanup of CTX-1693.
- **Known gap:** a webhook between the rename on GitHub and the rename commit
  finds no Workspace. The mirror writes that pull request or issue again at
  its next event. A transfer that also renames the repository gives an old
  name that GitHub does not know, so it changes nothing.

## Revision (2026-11-26): the unlink retraction deletes the mirrors

This revision replaces "Mirrored files stay in git" in the 2026-10-03
revision. Mirrors that stay after an unlink are stale context: a search
returns pull requests and issues of a repository that the Workspace no longer
has.

- **Delete on unlink:** when a GitHub source leaves the Workspace, the
  `unlink_retraction` host write job (ADR-052) also deletes the mirror files
  of that repository under `github/pulls/<owner>/<repo>/` and
  `github/issues/<owner>/<repo>/`. The deletes go in the same host commit as
  the knowledge retraction. The merge of the source removal is the approval,
  as for the knowledge files.
- **Same fence:** the mirrors stay when the fence of the retraction holds: a
  source names the repository again, a source file cannot be read, a stored
  source row still names the repository, or the tree is below format 3. When
  the fence lets the job continue, the mirrors go, also when no knowledge
  file goes.
- **Case:** the match of the owner and repository folders ignores case, so a
  mixed-case folder from before 2026-10-20 goes too.
- **One listing:** the retraction and the one-time cleanup of
  [CTX-1693](https://linear.app/ctxpipe/issue/CTX-1693) use the same mirror
  path listing (`github-mirror-paths.ts`).
- **Known limit:** a repository that left the Workspace before this revision
  keeps its mirrors. The one-time cleanup removes them.

## Revision (2026-10-25): issues follow linked repositories

- **Scope:** the issues of a linked repository, open and closed, are mirrored
  into every Workspace that links it, the same as closed pull requests. There
  is no setting; the link is the scope.
- **Files:** one file per issue, named by the issue number, because GitHub
  never reuses an issue number. Hydrate reads the file as an `Issue`. A
  GitHub issue or pull request URL in a mirror file links to the mirrored
  unit of that number, because GitHub numbers issues and pull requests from
  one sequence.
- **Workflow:** `github-sync-issue` is a separate workflow next to
  `github-sync-pull-request`, with the same target, stamp and commit path. It
  mirrors one webhook issue, or backfills a capped number of the most
  recently updated issues in one commit. An issue that GitHub no longer has
  (deleted or moved) is removed from the Workspace.
- **Triggers:** the `issues` event and the `issue_comment` event on an issue
  (not on a pull request) fan out to the linked Workspaces as the pull
  request events do. Hydrate starts the issue backfill of a new link with
  the pull request backfill. When the owner of an installation accepts new
  permissions, each GitHub link of that account gets one more issue backfill.
- **Permission:** the App needs **Issues: Read-only** and the **Issues**
  event. The issue credential asks only for that permission. When GitHub
  refuses the credential, the issue mirror skips with a warning that names
  the cause (permission not accepted, or repository not in the
  installation); the pull request mirror is a separate workflow and is not
  affected.

## Revision (2026-10-13): closed pull requests and RESOLVES

- **Policy:** each closed, non-draft pull request is mirrored: merged, or
  closed without a merge. Open pull requests are not. Every source reports a
  merged pull request as `closed`, so the policy reads only the state and the
  draft flag. The webhook, the `issue_comment` path, and the backfill use the
  same path as before. The backfill page asks GitHub for
  `states: [MERGED, CLOSED]`, so the 200 most recently updated closed pull
  requests share the existing page walk and cap. A page of 20 is still one
  GraphQL request; a pull request closed without a merge adds a REST read
  only when it overflows a nested list or has a rename, as a merged one does.
- **Graph:** a pull request closed without a merge keeps its node,
  `TARGETS Repository`, and `REFERENCES Issue`. It has no change edges and no
  `File` objects, because it changed nothing on the base branch. A merged pull
  request has `RESOLVES Issue` in place of `REFERENCES Issue` for each issue
  it closes ([ADR-033](ADR-033-graph-ontology-v2.md)). A revert pull request
  only references issues.
- **Known gap:** a pull request that is reopened after a close keeps its
  mirrored file until it closes again; open pull requests are not written.

## Revision (2026-10-03): mirror follows linked repositories

Workspaces replaced the context repository, so the target and scope below
(decisions 1–2, the `ctxpipe-context` setup step, the startup sweep and the
connector-preselect consequence) are superseded:

- **Target:** merged pull requests of a repository are mirrored into **every
  Workspace that links it** as a linked repository. Webhooks find those
  Workspaces in `workspace_linked_repositories` (normalized URL, org-scoped)
  and start one `github-sync-pull-request` run per Workspace with the
  webhook's installation connection; the idempotency key includes the
  Workspace id, so a replayed delivery is one run per Workspace. A failed
  enqueue answers 5xx so a redelivery retries. A repository no Workspace links
  mirrors nowhere. `issue_comment` events on unmerged pull requests are
  dropped before fan-out.
- **One workflow:** `github-sync-pull-request` mirrors the webhook's numbers,
  or, without numbers, backfills the 200 most recently updated merged pull
  requests. GitHub GraphQL returns a page of 20 with files, reviews, comments
  and review threads inline (one request per page, one durable step per
  page); REST reads one pull request only when a nested list overflows or a
  file was renamed (GraphQL has no previous path). Everything publishes as one
  commit, then `runConnectorRepositoryIngestionWorkflow` re-indexes the
  Workspace repository.
- **The link is the scope:** the mirror source is `{ provider: "github",
  gitUrl }` with no binding. The write broker's scope check
  (`assertConnectorMirrorScope`) is the single unlink authority: a write lands
  only if the Workspace tree still declares the repository in
  `repositories/*.md`. A mirror captured just before an unlink fails at that
  check instead of writing. The unlink retraction deletes the mirrored files
  (revision 2026-11-26). An operator can remove older leftovers one time with
  the cleanup of
  [CTX-1693](https://linear.app/ctxpipe/issue/CTX-1693)
  (`apps/backend/src/scripts/cleanupGithubMirrors.ts`): it deletes the
  mirrors of repositories that no source holds, and the mixed-case copies
  from before 2026-10-20.
- **Backfill trigger:** hydrate, before it records a revision's linked
  repositories, starts a backfill for each GitHub repository not yet in the
  Workspace's linked table (key `github-pr-backfill:<workspaceId>:<gitUrl>`).
  Links added in Settings and declarations committed with git are treated
  alike, and the step runs before the table changes so a replay still sees
  the link as new.
- **Connection:** the webhook's installation connection reads pull requests;
  a backfill uses the Workspace's GitHub connection. Without one the run skips
  as `no_source` and logs a warning.
- **No setup (dropped by this decision):** the `github/config.yaml` scope
  policy, the `connections.config.prMirror` binding with its setup phases, the
  install-time `contextRepository` field and every `ctxpipe-context` name
  heuristic are removed. Stale `prMirror` JSON in existing connection rows is
  ignored. Policy is fixed: merged and not draft.
- **Deploy:** queued runs of the retired `github-ensure-pr-mirror` and
  `github-sync-content` workflows complete as skipped through
  `github-pr-mirror-retired.ts` (delete it one release later). Queued
  `github-sync-pull-request` runs with the old input fail schema validation;
  accepted. Links that existed before this release get webhooks but no
  backfill, because their linked rows already exist.

Decisions 3–6 (paths, ingestion, deterministic graph, entity webhooks) stand,
with "context repository" read as "the Workspace repository".

## Context

GitHub source repositories are ingested as themselves (native git). Review
conversation, approvals, bot comments, and change lists are GitHub API
metadata, not git objects. Linear must keep GitHub pull requests as URL
references only ([ADR-022](ADR-022-linear-connector-git-native-mirror.md)).
Agents therefore see the merged tree and tidy docs, not the lived review
process that shapes how the company builds software.

The existing graph extractors will not invent pull-request nodes from Markdown.
`extractInstructionUnits` will LLM-read every `.md` file under a `./` root.
Dumping raw review threads into that machine is expensive and does not produce
typed change edges.

## Decision

1. GitHub remains one `connections` row (`type = github`). Pull-request
   capture is implied by repository setup, not a second product. `connections.config.prMirror`
   holds the context-repository binding (`repositoryId`, `branch`, `enabled`,
   `setupPhase`). No new connector type, no second OAuth app, and no user toggle.
2. Scope is the code-ingest picker. ctx| writes `github/config.yaml` on the
   context-repository target branch (no config PR to merge). The list is every
   ingested source repository except the context warehouse. Adding or removing
   picker repos updates that list. Operators may still edit the yaml to narrow
   a one-off backfill; the next picker sync overwrites it back to the picker.
   After the ingest picker, GitHub setup has a second step to create or confirm
   `ctxpipe-context`. That step is not a gate; skip on the picker still
   completes setup. ctx| does not auto-create the repository (that would need
   GitHub App Administration).
3. Content commits directly to the bound branch under
   `github/pulls/<owner>/<repo>/<number>--<id>.md`. One file per pull request:
   title, body, labelled human/bot reviews and comments, review decision, and
   changed **paths** with `added` / `modified` / `removed` / `renamed`. No
   diffs, patches, or CI logs.
4. After each successful write, run `runConnectorRepositoryIngestionWorkflow`
   on the context repository.
5. Graph extraction for these files is **deterministic** (no ReAct, no
   instruction LLM). It emits `PullRequest` and `File` objects and edges
   `ADDED` | `MODIFIED` | `REMOVED` | `RENAMED` from the pull request to each
   changed file, plus `TARGETS` to the source `Repository` and `File PART_OF`
   that repository (and owning package when classified). Locating `File` edges
   are graph-wide
   ([ADR-032](ADR-032-path-located-graph-edges.md)); PR change predicates are
   one instance. Instruction extraction skips all connector prefixes, not only
   `github/`.
6. Webhook `pull_request` (and review / PR conversation events) are **entity**
   signals for this mirror. They are not a fallback for source-repo reindex;
   default-branch `push` still owns that ([apps/backend README](../../../apps/backend/README.md)).

## Rationale

- Provenance stays on GitHub, so Linear attachments remain reference-only.
- Path-level change edges are available from the GitHub Files API without
  copying code that is already indexed on the source repository.
- File nodes are deduplicated by source repository + path so later pull
  requests share the same node.
- Promoting recurring review text into `InstructionUnit` / `Skill` is a later
  pass. This decision ships the warehouse and the change graph first.

## Consequences

- The hosted and self-host GitHub Apps already subscribe to `pull_request`;
  the handler must stop ignoring those events for bound mirrors.
- Conversation comments may require **Issues: Read**. Required-check
  conclusions require **Checks: Read**. v1 records review decision and file
  statuses with current Pull requests permission; extra signals land when
  those permissions exist.
- Context-repository ingest must not run the generic instruction LLM over
  any connector warehouse prefix (`github/`, `linear/`, `notion/`, `slack/`,
  `confluence/`).
- High-churn open pull requests are out of the default yaml (`states: [merged]`).
- Capture starts when GitHub repos are selected **and** a write target exists:
  an existing connector context repository, or an ingested `ctxpipe-context`.
  GitHub-only orgs with no context repository skip until one is bound (Linear,
  Notion, Slack, or they ingest `ctxpipe-context`). First sync is paced only
  by GitHub rate limits (default 200 newest merged PRs per source repo).
- Existing GitHub connections are swept on backend process start: each
  connection is enqueued to `ensureGithubPrMirror`. The call is idempotent
  (`unchanged` / `skipped_no_context`). This is how orgs that already selected
  repos pick up capture after deploy, without a picker re-save or a webhook.
- Connector setup (Linear, Notion, Slack, Confluence) preselects that same
  context repository: an existing connector bind if one is unambiguous, otherwise
  an ingested `ctxpipe-context` from GitHub setup.

## Alternatives considered

- **Expand Linear GitHub attachments:** Rejected; contradicts ADR-022 and
  blurs provenance.
- **Copy diffs into the context repository:** Rejected; double-indexes code
  already ingested from the source repository.
- **Query-time GitHub MCP as the durable path:** Rejected; git-native
  durability is the product store.
- **Overload `Decision` for every merged pull request:** Rejected; a merge is
  not a decision node. Change edges hang off `PullRequest`.

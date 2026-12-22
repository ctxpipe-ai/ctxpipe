# Issue tracker: Linear

Issues, plans, and specs (you may know a spec as a PRD) for this repo live in Linear: team **CTX**, project **ctxpipe**. Use the `linear-server` MCP tools. Write each issue id as a link: `https://linear.app/ctxpipe/issue/<ID>`.

## Conventions

- **One issue per ticket.** A large effort is an epic issue with sub-issues (`parentId`). Do not put many tickets in one issue.
- **Plans and specs** are Linear documents in the project. Link each document from its epic. A ticket copies the section of the plan that it implements into its description.
- **Milestone.** Add the milestone of the effort (for example "Workspaces (PR 280)") to each issue of that effort. Do not add a milestone to work outside the effort.
- **Dependencies** are Linear relations (`blockedBy`, `blocks`, `relatedTo`), not text.
- **No duplicates.** Before you create an issue, search Linear by title words and by the CTX ids that the work names (include archived issues).
- **Status.** Use the workflow states below. Closed states `Canceled` and `Duplicate` also exist.
  - `Backlog`: an idea that is not ready to work on. Humans and agents explore it together first. Work that only waits for another issue is also here, blocked by that issue (`blockedBy`). Whoever closes its last open blocker moves it to `Todo`, if its plan is approved.
  - `Todo`: ready for an agent to pick up. A ticket with no agent and no open PR that waits for an event outside the work (for example a date) is also here, with a comment that says when to pick it up.
  - `In Progress`: an agent works on it now. Review agents count as work. A ticket with an open PR that asks nothing of a person stays here.
  - `Waiting for human`: blocked. A person must act before the work can continue: a decision, an approval, a login, a check. (This state was named `In Review` before 2026-10-18.)
  - `Done`: complete. All work is landed and nothing is open.
- **Waiting for human.** Before you move a ticket to this state, write a comment that starts with the line `Needs: <the action>`, with a link, for example `Needs: approve ctxpipe #123`. Two more lines follow: `Recommended: <the answer you recommend, and why>` and `No answer: <what you do, or what stays blocked>`. It stays the last comment while the ticket waits. The Linear view [Needs you](https://linear.app/ctxpipe/view/20c82beb-ab5b-468f-89f6-6d7833c0ab09) shows all waiting tickets: it is the one list for all leads, so do not keep a list of your own. The state names no person. A ticket that waits only for a preview or for a branch to merge stays `In Progress`. When the human acts, a ticket with more agent work goes back to `Todo`.
- **State of a new issue.** Set the state when you create an issue: `Todo` when it is part of the current goal (for example a follow-up that you found in the work), `Triage` when it is not. Never leave it in the default `Backlog`, unless it only waits for another issue: then use `Backlog` with `blockedBy`. A new issue in the Factory project at `Todo` starts an agent of its own (a `linear-ctx-<n>` agent), so check for it before you start a builder.
- **Archived issues.** An archived issue does not show in `list_issues` without `includeArchived: true`, and `save_issue` cannot add a relation to it. Link it in text, or restore it first.
- **Triage roles** are the `Agent` labels and the `Triage` state (see [triage-labels.md](triage-labels.md)).
- **Comments** hold progress, decisions, and evidence, newest last. The final comment (or the description) holds the resolution: what shipped, the commits, the proof, and the follow-up issues.
- **Ticket notes.** The note that an implementing agent writes (what, why, tests, risks) goes in the issue description or a comment, not in a file in the repo.
- **Public repo, public text.** Never put a customer or organization name, slug, id, repository name, or email into an issue, a comment, or a document. Linear copies issue titles into branch names.

## Workflow rules

- **Plan review gate.** A ticket gets a plan (in its description) before work starts. [Who decides](working-with-the-cto.md#who-decides) says which plan needs an approval. A ticket whose plan needs one moves to `Todo` only after it. A ticket of an approved plan links that plan.
- **Delegation brief.** Before you give a ticket to a sub-agent, fill in the [builder brief](builder-brief.md). Follow the sub-agent model rules in root `AGENTS.md`. Record the agent in a comment.
- **Claim.** Set `In Progress` and the assignee before you start. One owner per ticket.
- **Review before Done.** Each diff gets the adversarial review (Standards, Spec, Simplicity, and Security when it applies), and the fixes, before the ticket is `Done`. A ticket can be `Waiting for human` earlier, when the work or its review needs a person. `factory check` runs these critics before each push ([code-review skill](../../.agents/skills/code-review/SKILL.md)); do not start review sub-agents.
- **Split.** When a ticket grows, create follow-up issues and relate them in both directions.

## When a skill says "publish to the issue tracker"

Create a Linear issue in team CTX, project ctxpipe, with the matching milestone and parent. For a spec or a plan, create a Linear document in the project and link it from the epic.

## When a skill says "fetch the relevant ticket"

Read the issue with `get_issue` (and its documents and comments when the work needs them). The user normally passes the CTX id or the URL.

## Wayfinding operations

Used by `/wayfinder`. The **map** is an epic issue with one **child** sub-issue per question.

- **Map**: the epic description (Notes, Decisions so far, Fog). Put a long map in a Linear document linked from the epic.
- **Child ticket**: a sub-issue with the question in the description. The `Type` label records the ticket type (`Spike` for research and grilling, `Feature` or `Improvement` for a prototype, `Chore` for a task).
- **Blocking**: `blockedBy` relations. A child is unblocked when every blocker is `Done`.
- **Frontier**: the sub-issues of the epic in `Todo` that are unblocked and have no assignee; the oldest wins.
- **Claim**: set `In Progress` and the assignee before any work.
- **Resolve**: write the answer in a comment, set `Done`, then add a short pointer (gist and link) to Decisions so far in the epic.

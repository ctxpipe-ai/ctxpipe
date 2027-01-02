---
name: code-review
description: Review a branch along the critics of `critics.json` — Standards, Spec, Simplicity, and Security when its triggers match. `factory check` runs the critics and stores their verdicts for the merge gate. This skill is the entry to it; it holds the rules of each critic. Use when the user wants to review a branch, a PR, work-in-progress changes, or asks to "review since X".
---

The critics review the diff between `HEAD` and a fixed point along separate axes:

- **Standards** — does the code conform to this repo's documented coding standards?
- **Spec** — does the code faithfully implement the originating issue / spec?
- **Simplicity** — is the machinery essential for the job, or accidental leftover?
- **Security** — only when the diff touches a trust surface (the `triggers` of `critics.json`), or has a dependency hunk (see below).

Each axis reviews alone, so that one axis cannot hide the findings of another. Do **not** run the review as spec-only.

Spec, Standards and Simplicity skip each dependency hunk (`skipDependencyHunks`): a hunk that only moves a dependency to another version, for example a lockfile or a version range in `package.json`. The factory decides which hunks are dependency hunks (factory `machines/cli/README.md`, "Review critics"). Each dependency hunk makes the Security critic run, also outside its triggers. Thus a batch of dependency updates gets only the Security review.

The issue tracker should have been provided to you — run `/setup-matt-pocock-skills` if `.ai/agents/issue-tracker.md` is missing.

## Run the critics with `factory check`

The critics are in [`critics.json`](critics.json). Each one has its intent, its triggers, and the reasons for which it may be skipped. It also has its reviewers (model and effort) and its `inputs`: the files that hold its rules and its prompt. When a critic has two reviewers, they run in parallel and the critic reports the union of their findings. `factory check` runs them beside the selected checks ([factory-check skill](../factory-check/SKILL.md)). Do not start review sub-agents.

1. Commit the change. The critics review the committed diff of the branch against `origin/main`. The merge gate looks up their verdicts for that diff.
2. Run `factory check --repo . --input <ticket or brief file>`. It uses the agent host profile (see the [factory-check skill](../factory-check/SKILL.md)). It plans each critic (`run-full`, `run-delta`, `carried` or `not-applicable`, with a reason). It runs one headless reviewer for each planned reviewer, records each verdict, and prints each finding with its file and line.

   The critics read the description of the open pull request. When the ticket asks for a result in the pull request text (for example a measurement, or proof after a deploy), write the description to a file before the first push. Give that file with `--description <file>` in each run before the push. Create the pull request from the same file (`gh pr create --body-file <file>`). After the push, edit the description in the pull request: `factory check` reads that description, not the file. When the description changes, `factory check` reviews again only the hunks with a finding. `factory check` refuses a file with a `## Decisions` section, because decisions come only from the pull request.

3. Before the next run, fix or dispute each blocker and should-fix finding. In the commit message of each fix, name the rule or the requirement that the code broke. Then check the other inputs, callers and places where the code can break it, and what the fix itself broke. Commit, and run `factory check` again. It reviews only the hunks that changed or that had a finding; it carries the other hunks.
4. Give the user the findings under one heading for each critic. Do not merge or rerank them (see _Why separate axes_).

Give the same `--input` files in each run of a branch. A changed ticket or brief makes the next round review every hunk again.

The reviewers read the rules of each critic below through the `inputs` of `critics.json`, at the merge base. To change a review rule, change it here, not in the factory.

The merge gate checks that each critic has a stored verdict for the PR diff (job `Merge gate critics`). Its report is the job summary of the `Merge gate` check run, and `decision/summary.md` in the artifact `merge-gate-decision` (the factory-check skill, step 8). The gate posts no PR comment. The job waits up to 15 minutes for the verdicts of the head, so a `factory check` that ends in that time needs no rerun. When the report says that a critic is missing, run `factory check` on the PR head, then re-run the failed jobs (`gh run rerun <run id> --failed`). The job `Merge gate critics` fails too when a critic is missing, so it looks up the verdicts again. A rerun of only the `Merge gate` job reads the old record. The gate proves that an agent recorded a review of the hunks. It does not prove that the review was sound.

## Dispute a finding

You cannot close a finding alone. When you think that a blocker or should-fix finding is wrong, dispute it with evidence:

1. Write a file outside the checkout, for example `$TMPDIR/disputes.json`, such as `{"disputes": [{"finding": "f:0123abcd", "kind": "factual", "reason": "...", "evidence": {"kind": "code", "path": "src/a.ts", "line": 12}}]}`. `finding` is the id that `factory check` prints before the finding. `kind` is `factual`, `rule-unseen`, `stale`, `duplicate`, `out-of-scope` (add `"followUp": "CTX-123"`, the follow-up ticket), or `rule-or-scope`. Never commit the file: it holds your reasons, and the repo is public.
2. Give evidence: a `rule` (`AGENTS.md`, an ADR, a skill or `lessons-learned.md` as it is on `main` before the PR), a `test` that disproves the finding, or `code` that the critic missed. A rule that the PR adds or changes is not evidence. A dispute without valid evidence counts as no answer.
3. Run `factory check --repo . --input <ticket> --disputes <file> --implementer <your model>`. The same critic withdraws or upholds the finding. It withdraws only for new information that it names. A model of another family arbitrates an upheld should-fix, but never a Security finding.
4. In some cases, only a ctxpipe developer can decide. The cases are:
   - You dispute a blocker.
   - The Security critic upholds its finding. A Security finding closes without a person when its critic withdraws it for new information, or when a later review does not raise it again (step 6).
   - You defer a Security finding as `out-of-scope`. For a Security finding, scope is never a reason for the critic to withdraw.
   - Your dispute is about a rule or about the ticket scope.
   - The arbiter upholds the finding.
   - Another PR disputed the same finding with the same rule. A rule can be missing.
5. For each of these cases, `factory check` fails and prints `ESCALATED` with the finding, your dispute and its evidence, and the answers of the critic and the arbiter. The finding then holds its hunks: each later `factory check` fails and prints `HELD <id>` while the hold stays. A finding that names no changed hunk holds only the hunks of its file, also when that file comes into the diff later.
6. A finding that you fix, Security too: commit the fix and run `factory check`. The hold ends when a later review of the same critic, on a diff that still has the held hunk, does not raise the finding again. Do not ask a person about a finding that you fixed.
7. Any other escalated finding: ask the human in your conversation. Show them that text. Do not ask in a ticket or a PR comment. Record only a decision that the human states there.
8. The CTO says that a finding is wrong or not a risk, a Security finding too: the lead writes the CTO's words into the `## Decisions` list of the PR description, as `- <the claim in words> (f:<8 hex>): "<the CTO's words>" (CTO, YYYY-MM-DD)`. Then run `factory check` again. The critic gets the decision, and its review ends the hold. No register entry is needed (the CTO, 2026-12-22: "it should be enough for dismiss false positives, but we do want to keep the risk register for actual SECURITY risks"). Never write a decision that the CTO did not state. When the CTO says that the finding stands, fix it (step 6).
9. A Security finding whose risk is real and that the CTO accepts: the Security critic keeps the finding, and only an entry of the risk register covers it. Run this without a question: `factory risk propose --finding <id> --impact "..." --threat-actor "..." --description "..." --why-not-fixed "..." --decision "<the CTO's words>" --decider CTO` (`factory risk propose --help` says what each field holds). Give the id of the `ESCALATED` line. It opens a PR in the private factory repo and prints the PR link as its last line. Show the human that link, so that they can open it. It requires the PR approval of a human code owner. Never approve it yourself. After that approval, merge it. After that PR merges, run `factory check` again: the entry ends the hold.
10. Do not quote the reasons of an entry in a dispute.

## The rules of each critic

The reviewers of `factory check` read this section through the `inputs` of `critics.json`. The fallback below uses it too.

**Rules that a check decides.** The repo CI already enforces these exact cases (CTX-1120). Do not report them:

- A new ADR file that `.ai/memory/decisions/index.md` does not list: `scripts/ci/check-adr.mjs` (`policy:adr`). Whether a change needs an ADR stays a review judgement.
- A single-use scalar constant (a string or number) at module scope: `scripts/ci/check-module-scope-values.mjs` (`policy:module-scope-values`). Arrays, objects, and calls at module scope stay a review judgement.

**Standards critic.** The standards sources are the files in the repo that document how to write code: each `AGENTS.md`, `.ai/memory/lessons-learned.md`, and files such as `CONTRIBUTING.md`. Report, for each file or hunk, (a) each place where the diff breaks a documented standard, with the file and the rule; and (b) each baseline smell below, with its name and the hunk. A documented standard can be a hard violation. A baseline smell is always a judgement call. Skip what tooling enforces, including the two cases above.

For a UI diff, check that it reuses shared components (`apps/ui/AGENTS.md`, "Reuse shared components"). Search the code for a shared component with the same meaning as each hand-styled block in the diff (an alert, a banner, a status, a card, an empty state, a dialog frame). Report a should-fix when the diff hand-styles what a shared component already does, or when it repeats a hand-made block that should become one component. Name the component to use. A custom block with an inline comment that says why a shared component does not fit is not a finding when the reason holds; when it does not hold, report it and say why.

Check each changeset that the diff adds or changes ([`.changeset/README.md`](../../../.changeset/README.md), "Kind"; ADR-020, item 7). Report a should-fix when a non-empty changeset is not one or two sentences that an operator or a user can act on, after its kind tag and its bold area label (`fix: **MCP:** …`). Report a should-fix when a changeset names a package for a change that only touches tests, CI or internal structure, or that fixes a feature that no published version has: such a change gets an empty changeset. A breaking changeset may add its upgrade steps after the two sentences.

The smell baseline is a fixed set of Fowler code smells (_Refactoring_, ch.3). It applies even when a repo documents nothing. Two rules bind it:

- **The repo overrides.** A documented repo standard always wins; where it endorses something the baseline would flag, suppress the smell.
- **Always a judgement call.** Each smell is a labelled heuristic ("possible Feature Envy"), never a hard violation.

Each smell reads *what it is* → *how to fix*; match it against the diff:

- **Mysterious Name** — a function, variable, or type whose name doesn't reveal what it does or holds. → rename it; if no honest name comes, the design's murky.
- **Duplicated Code** — the same logic shape appears in more than one hunk or file in the change. → extract the shared shape, call it from both.
- **Feature Envy** — a method that reaches into another object's data more than its own. → move the method onto the data it envies.
- **Data Clumps** — the same few fields or params keep travelling together (a type wanting to be born). → bundle them into one type, pass that.
- **Primitive Obsession** — a primitive or string standing in for a domain concept that deserves its own type. → give the concept its own small type.
- **Repeated Switches** — the same `switch`/`if`-cascade on the same type recurs across the change. → replace with polymorphism, or one map both sites share.
- **Shotgun Surgery** — one logical change forces scattered edits across many files in the diff. → gather what changes together into one module.
- **Divergent Change** — one file or module is edited for several unrelated reasons. → split so each module changes for one reason.
- **Speculative Generality** — abstraction, parameters, or hooks added for needs the spec doesn't have. → delete it; inline back until a real need shows.
- **Message Chains** — long `a.b().c().d()` navigation the caller shouldn't depend on. → hide the walk behind one method on the first object.
- **Middle Man** — a class or function that mostly just delegates onward. → cut it, call the real target direct.
- **Refused Bequest** — a subclass or implementer that ignores or overrides most of what it inherits. → drop the inheritance, use composition.

A single switch that replaced a one-adapter seam is not Repeated Switches. A type that matches `.ai/memory/glossary.md` is not Primitive Obsession. Speculative Generality is a local hint; leftover analogue / “should this table exist?” belongs on **Simplicity**.

**Spec critic.** Report (a) the requirements of the spec that are missing or partial; (b) the behavior in the diff that the spec did not ask for (scope creep); and (c) the requirements that look implemented, but where the implementation looks wrong. Quote the spec line for each finding.

An artifact that a repo rule or a CI check requires is in scope of each spec, also when the spec says "change nothing else". Do not report it as scope creep. Examples are the changeset that every PR needs (`AGENTS.md`, Package releases), the row of a renamed test in `scripts/ci/test-classification.tsv`, the regenerated lockfile, and the matching `index.md` row.

**Security critic.** Review only the trust surfaces that the `intent` of `critics.json` names. Report each place where the diff does one of these:

- It gives a job, a token, or a role more permission than its job needs. Or it gives a credential to a job that runs PR code, or to a third-party action that is not pinned by commit.
- It breaks the GitHub environment rules of `AGENTS.md`: `Production` and `Preview` share a credential, or a check that calls an outside service does not use `workbench`.
- It lets one organization read or change the data of another organization, or it skips an auth check.
- It trusts data that a less trusted writer can make (PR code, a fork, an artifact found by name, a model answer) for a decision that needs trust.
- It sends a secret, a customer identifier, or private data to a public artifact, a log (but see "Internal ids in private logs" below), a PR comment, or an outside provider (_Customer privacy_ in `AGENTS.md`).
- It runs new code at install, at check listing, or at check discovery.
- In a dependency hunk, it moves a dependency to a source or a ref that a less trusted writer controls: a git, tarball or other registry source, a tag or branch in place of a commit, an image tag with no digest where the old line had one, or a new exception to the release-age or build-script rules of `pnpm-workspace.yaml`. A lockfile entry that adds an install script runs new code at install. A new bin entry is a finding only when its name shadows a command. That is a system command, or a command that a package script, a hook, a CI step or the factory runs. pnpm puts `node_modules/.bin` first on the PATH of each script, so such a bin runs in place of that command. Any other bin runs only when someone calls it by its name.

A guardrail bypass inside a sandbox is not a finding: the sandbox is the security boundary. A change that keeps the same trust is not a finding. A person or agent with write access to this repository is trusted outside the diff. A path that needs such a writer to act outside the PR under review (for example, a push to the version PR branch) is not a finding. The diff under review still gets each check above (CTO, 2026-12-22).

A blocker or should-fix finding names three things in the fields of the answer, and the fix in its summary. `factory check` records a finding with an empty field as a nit, except a repeat of an earlier finding, which keeps its hold.

- **Actor**: who can do it, with no write access to this repository. For a check above, the actor can also be the code of a dependency, a model answer, repository content in a sandbox, PR code that runs beside a credential or changes its own gate, or a steered agent session. A steered session is an actor only for what the diff gives it: a wider permission, a new credential, or outside text that now reaches it. For a secret or private data that goes to the wrong place, the actor is the party that receives it.
- **Path**: each step from the actor to the effect, in the code as the diff leaves it.
- **Effect**: what the actor gets that they do not have today.

These have no such actor or effect, so they are at most a nit:

- A person who configures or runs their own installation, and who only harms that installation. When the code sends a secret of that person to a party that the person did not choose, it is a finding.
- A defect that no actor can cause or use: a failed cleanup, a missing log line, a race between trusted steps, a workflow that does not start. The Spec critic reports wrong behavior. When code of a less trusted writer is still active in the defect (for example, a job of a repository that outlives its lock), it is a finding. A control that lets the work go on when the control itself fails or gets no answer (it fails open) is a finding too: the actor is who the control must stop.
- An actor who can only slow or stop their own run, or a tool that only this team runs. These are effects: to slow or stop a service that customers share, to get past a limit that protects other people, and to make or change data that a person or a gate relies on, in a tool of this team too.
- Text that describes a control wrongly, when no agent follows it as an instruction and the control itself is unchanged.

A line of `## Decisions` closes a Security finding when the CTO's words say that the finding is wrong or not a risk. When the words accept a real risk, keep the finding: only an entry of the risk register covers it.

A check that `factory check` runs on the agent host is not a CI job. Branch code on that host already runs as the user of the login keychain. It can read each key that the host gives that user with no prompt. A local check can give such a key to the code of the checkout on that host. When the provider caps the spend of that key and limits it to a test scope, the check keeps the same trust. It is not a finding. Examples are a model key for evals and the org key of a local test stack.

These are still findings: a key with no cap at the provider, a production key, and customer data. A CI job that gives a credential to PR code is a finding too.

**Internal ids in private logs.** For each critic: an internal id or a count in our private logs and telemetry is not a finding. The CTO's words are the two quotes: "Yes, ids are fine in private logs (Recommended)" (CTO, 2027-01-02), the option that the CTO chose, and its text, "our private logs and telemetry may hold internal ids (of an organisation, a repository, a Workspace, a user) and counts; they never hold content, names, email addresses or secrets."

The rest of this rule only says that the checks above stay. An id in a public text, in a CI job log of this public repository, in an error answer or in a log that the product shows to its users is still a finding. An id that a change sends to a new outside provider is still a finding. So is content, a name, an email address or a secret in any log. The prompt text in HyperDX spans stays as [ADR-061](../../../.ai/memory/decisions/ADR-061-hosted-ctxpipe-on-aws-behind-cloudflare.md), decision 25, permits.

**Simplicity critic.** Apply each rule of [`.agents/skills/simplicity-audit/REVIEW-BRIEF.md`](../simplicity-audit/REVIEW-BRIEF.md) to the diff, and report in the shape of that brief. Spec-match is not a defense.

**Visual critic.** It judges each changed baseline screenshot (`**/screenshots/*.screenshot.png`) with `pnpm visual:review`. The rules, the rubric and the prompt are in `packages/visual-review`, not here, so that the command, the factory and a fork use the same rules. Do not judge a screenshot outside the command. With `--judge agent`, you judge the images of a request, and the command checks and reports your verdict. The command prints one verdict for each changed screenshot or group: `intended`, `regression`, `noise` or `unsure`, with a severity. A screenshot id is `<story id>[@<snapshot>].<viewport>`. Screenshots with the same diff form a group. A judge looks at one screenshot of the group and at two samples. The verdict line of the group names each screenshot of the group. With `--json`, each screenshot of the group has its verdict, with `groupedWith`. A `regression` with severity `major` or `blocker` blocks: the command exits with code 1. Exit code 2 means that the review is not complete. To accept a change, commit the new baseline. A verdict does not accept a change.

The `visual` entry of `critics.json` is a command critic ([CTX-1198](https://linear.app/ctxpipe/issue/CTX-1198)). It runs only when the diff changes a file that matches `**/screenshots/*.screenshot.png`. `factory check` runs its `command` in an export of the merge base, never in the checkout: `pnpm --reporter=silent visual:review --judge jev --images <review folder>/binary --head-stories <review folder>/head --rubric <review folder>/head/packages/visual-review/rubric.json -- <paths>`. The code of the critic is the merge-base code. The rubric is the rubric of the PR head, as data ([CTX-1264](https://linear.app/ctxpipe/issue/CTX-1264), ADR-063 rule 9): a PR that changes `packages/visual-review/rubric.json` is judged with its own rubric. The factory copies the head file into the review folder (`command.headFiles`), and the command validates it with a strict schema. An invalid rubric file is an `ERROR`, never a pass. The gate report names a PR that changes the rubric, so read that change as you read code. The kind and the purpose of a story also come from the PR head ([CTX-1311](https://linear.app/ctxpipe/issue/CTX-1311)): the pattern `apps/ui/**/*.stories.tsx` in `command.headFiles` makes the factory copy each story file that the PR changes, and `--head-stories` reads it there first, else at the merge base. The gate report names each changed story file too. The command reads `base/<path>` and `head/<path>` for each path, compares them with its own compare engine, and prints one verdict for each path, with `path`. It reads no manifest from the branch. A new screenshot (no base image) is judged on its own against the rubric, in one model call for the new screenshots of one story at all its viewports ([CTX-1224](https://linear.app/ctxpipe/issue/CTX-1224)). A removed screenshot is `unsure`, and an image pair in the tolerance of the visual check is `noise`; neither calls a model. The factory makes `regression` with `blocker` a blocker, `regression` with `major` a should-fix ([CTX-1469](https://linear.app/ctxpipe/issue/CTX-1469)), `regression` with `minor` or `none` and `unsure` a nit, and `intended` and `noise` no finding.

The critic judges with Jev 1.14 only, through the OpenRouter Decisions API ([ADR-063](../../../.ai/memory/decisions/ADR-063-visual-critic-decides-with-jev.md)). Jev answers questions with probabilities and gives no text. After a Jev `regression`, one call to a cheap vision model (the explainer) adds the evidence and a fix to the summary, or says that it sees no visible defect. The explainer never changes the verdict or the severity, and it runs only while the budget has room for it ([CTX-1256](https://linear.app/ctxpipe/issue/CTX-1256)). The visual critic gives feedback. A worse area or quality with a probability of 0.5 or more is a `regression` with severity `minor`, which is a nit and does not block (owner decision, ADR-063). A flagged area or quality with a probability of 0.8 or more on a new screenshot, or 0.9 or more on a changed screenshot, is a strong signal: the severity is `major`, which the factory makes a should-fix. Fix it, or override it with a reason ([CTX-1469](https://linear.app/ctxpipe/issue/CTX-1469), [CTX-1493](https://linear.app/ctxpipe/issue/CTX-1493), ADR-063 rule 18). A new story also gets a design review from a vision model: it compares each element with the elements around it, and writes its findings and fixes into the summary. It can make the verdict `regression`. The severity is `major` (a should-fix) when a finding names a rubric principle with evidence and a fix, else `minor`. It never gives a blocker ([CTX-1493](https://linear.app/ctxpipe/issue/CTX-1493), ADR-063 rule 19). A changed screenshot where an element is added, removed or replaced in a large region gets the same design review of its head image, in place of the explainer: it judges the changed area and its neighbors as new UI in its context, not against the base image. One screenshot stands for alike diffs, and a run reviews at most 4, the largest first ([CTX-1509](https://linear.app/ctxpipe/issue/CTX-1509), ADR-063 rule 20). A worse density alone is only `unsure`. The finding names the area or quality, the probability of Jev, the region when Jev placed one, and copies of the `before`, `after` and `diff` images in a private folder of the system temporary folder. For a new screenshot, it names only the `after` image, and a flag whose highest probability is under 0.8 is only `unsure` ([CTX-1267](https://linear.app/ctxpipe/issue/CTX-1267)). A probability from 0.2 up to 0.5, or a question with no answer, is `unsure`, which is also a nit. The critic passes, unless the run fails: a Jev reply that is not usable, a missing key, or a spend stop is an `ERROR`.

For each suspected regression:

1. Read the explainer text, if there is one, and look at the images that the finding names. The explainer can be wrong: the images decide.
2. If the change is a defect, fix it, and commit the new baseline.
3. If the change is intended, say why in the PR description. A nit needs no more. A should-fix (a strong Jev flag) also needs an override with that reason (see **Override**).

A nit needs no override. A reused verdict (the same images, brief, head rubric and changed head story files) has no image paths, because the shared store keeps only the verdict word and the severity. Then compare the images yourself: the base image is `git show <merge base>:<path>`, and the head image is the file in your checkout. A change where nothing got worse is `intended` only when the brief or the source diff explains it; else it is `unsure`. A new screenshot goes to Jev too, with the questions of a new screenshot. To get a written verdict of a model, run `pnpm visual:review --judge model` or `--judge agent` on your own machine.

A PR that changes a screenshot needs `MODEL_PROVIDER_API_KEY` on the host that runs `factory check`. On a Mac, store the key once in the login keychain item `factory-model-provider`: `security add-generic-password -s factory-model-provider -a "$USER" -w`. Without a key, the visual critic is an `ERROR` and records nothing. A missing key never gives a pass.

The factory stores each visual verdict by the repo, the critic version, the path, the hashes of the two images, the hash of the brief ([CTX-1199](https://linear.app/ctxpipe/issue/CTX-1199)), the hash of the head rubric, and the hash of each story file that the PR changes. Thus a change to one story file makes each screenshot of the PR due again. The critic version includes the `inputs` of the `visual` entry: the code of `packages/visual-review` (its prompt, model choice and compare engine), its merge-base `rubric.json` and `pnpm-lock.yaml`. A second run on the same images reuses the verdict and calls no model, also when the verdict is a `regression`. A new run does not give a new judgment. To change the verdict, change the image or override the verdict. When two writers stored different verdicts for the same images, the more severe verdict counts.

- **Spend limit.** The visual critic may spend $1.00 for each PR, across all runs ([ADR-063](../../../.ai/memory/decisions/ADR-063-visual-critic-decides-with-jev.md), [CTX-1491](https://linear.app/ctxpipe/issue/CTX-1491)). Jev costs about $0.0004 for each judged screenshot, and the design review of a new story or of a redesigned area about $0.02, so a large UI change costs about $0.06 to $0.30 a round. A higher spend is unusual. When the next run would pass the limit, `factory check` gives an `ERROR` and does not run the command. Ask the human. Only on the human's word, run `factory check --critic-limit-usd <dollars>`. Else make fewer screenshots change: fix a shared cause one time. The limit prevents an accidental spend. It does not stop a hostile writer, because a writer can give another branch or a higher limit. Thus each raised limit is recorded with its writer, and the gate report shows it. The command has its own hard stop too: with `--budget-usd <n>`, `visual:review` makes no more model calls when the spent cost reaches `n`, marks each screenshot that it did not judge `unsure` with the error "Budget reached", and exits with code 2 ([CTX-1227](https://linear.app/ctxpipe/issue/CTX-1227)). Each verdict with no error was judged, so a rerun needs only the rest ([CTX-1272](https://linear.app/ctxpipe/issue/CTX-1272)). The `visual` entry passes `--budget-usd {budgetUsd}`: the factory gives the rest of the $1.00 limit of the PR ([CTX-1233](https://linear.app/ctxpipe/issue/CTX-1233)). Thus one run cannot pass the limit by more than one model call. A factory release without the placeholder passes the text `{budgetUsd}` as it is. `visual:review` refuses it, so the critic is an `ERROR`, never a pass.
- **Override.** A Jev nit needs no override. A strong Jev flag is a should-fix, and a later judge can give a blocker. No model can rebut the command, so a dispute of another kind goes to a person. When you are sure that such a should-fix or blocker is wrong, override it in the disputes file: `{"finding": "f:0123abcd", "kind": "override", "reason": "...", "evidence": {"kind": "code", "path": "<the screenshot path>"}}`. The reason says why the verdict is wrong, in 40 to 300 characters of plain words, with no id, hash or key. The gate report shows the reason, the writer and the commit, so write no customer name in it. Only a visual finding takes an override.

## Without the factory

Use this procedure only when `factory` is not installed (for example, for a contributor from a fork). You are the one agent. Do not start sub-agents.

1. Get the fixed point from the user. If the user gave none, ask for it. Make sure that `git rev-parse <fixed-point>` resolves and that `git diff <fixed-point>...HEAD` is not empty. Read the diff and `git log <fixed-point>..HEAD`.
2. Find the spec: an issue in the commit messages (use `.ai/agents/issue-tracker.md`), a path from the user, or a Linear issue or document for the branch. If you find none, ask the user. If there is none, skip Spec.
3. Review the diff on one axis at a time, in this order: Standards, Spec, Simplicity. Use the rules of that critic above. Write the findings of an axis before you start the next axis.
4. When the diff touches a trust surface (the `triggers` of `critics.json`), review Security with the rules of the Security critic above.
5. When the diff changes a baseline screenshot (`**/screenshots/*.screenshot.png`), review Visual with `pnpm visual:review`. It reads the manifest of the last visual run, `.ci-results/visual/manifest.json` (or the path of `--manifest`). The visual capture of Storybook will write it; no command in this repo writes it yet (the capture tickets of the visual review plan). If the manifest is not there, say that Visual was skipped, and why.
   - When the PR is not your own work, skip Visual and say why. PR code can change `visual:review` and its manifest, and it can read your key. No trusted command makes the manifest of a PR yet.
   - With a model key: run `pnpm visual:review --brief <ticket or brief file>`. It uses your `MODEL_PROVIDER_API_KEY` and `MODEL_PROVIDER_URL` (OpenRouter by default). `--judge jev` judges as the factory critic does (Jev only). `--filter jev` asks the cheap Jev filter first, and the explainer model only when Jev does not accept the change.
   - Without a key: run `pnpm visual:review --judge agent --brief <ticket or brief file>`. For each screenshot that needs a judgment, it writes `<session>/<screenshot id>/request.md` and the images. The session is a new private folder in the temporary folder of the system, and the command prints it. It never keeps a verdict in the run folder or the checkout, because PR code can write those. Read each `request.md` and its images, and write `verdict.json` in the same folder, as the request tells you. Then run the command that the request gives: the same options with `--session <session>`. It reads each `verdict.json` of that session and checks it against the verdict schema.
   - Exit code 2: the review is not complete (a verdict is missing or does not match the schema). Fix the cause and run again. Exit code 1: a verdict blocks.
6. Give the findings under `## Standards`, `## Spec`, `## Simplicity` and, when they ran, `## Security` and `## Visual`. Do not merge or rerank them. If you skipped Spec, Security or Visual, say so. End with one line: the count of findings and the worst finding of each axis.

## Why separate axes

A change can pass one axis and fail another:

- House style and the wrong behaviour → **Standards pass, Spec fail.**
- Exactly what the issue asked, against house conventions → **Spec pass, Standards fail.**
- Matches the spec and looks clean, but the spec kept leftover analogue machinery → **Spec pass, Simplicity fail.**

Reporting them separately stops Spec-match from hiding accidental complexity.

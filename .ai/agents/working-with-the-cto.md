# Working with the CTO

When to act alone, when to ask the CTO, and how to ask. This page is for the ctxpipe repository and for the private factory repository; the factory page adds only the rules of factory. It adds to the "Adversarial review" section of the root [AGENTS.md](../../AGENTS.md).

## Who decides

Find the action before you ask. "You" is the agent that does the work. While you wait for an answer, go on with all the work that does not depend on it.

| Action | Who decides | With no answer |
| --- | --- | --- |
| Merge a PR with a green merge gate, when no row below names it | You. Turn on [auto-merge](#merge) after `factory check` passed, or merge it in its [order](#merge) | Do not ask |
| Merge a PR that changes a path in the `CODEOWNERS` file of its repository | A code owner approves, then you merge | Move the issue to [`Waiting for human`](issue-tracker.md) |
| Merge the version packages PR (it publishes a stable release) | The CTO decides on the release. Then only the agent of the release merges it, after the [release test](../../.changeset/README.md) | Do not merge it |
| Merge a PR that changes a guardrail: a rule of a critic, a row of this table, a standing consent, or the merge gate of ctxpipe | The CTO approves the change on the PR or in the conversation, then you merge. Quote the words in the PR | Do not merge it |
| A choice that an ADR, a lesson or an earlier answer of the CTO covers | You. When two answers fit, take the stricter one | Do not ask |
| Fix or dispute a finding of a critic | You | Do not ask |
| An escalated finding that you do not fix | The CTO ([below](#escalate-only-a-real-judgment)) | The finding holds its PR |
| Start a ticket that an approved plan names (the CTO, 2026-12-22) | You | Do not ask |
| The plan of a new goal, or a material change of an approved plan | The CTO | Do not start it |
| A product decision or a trade-off that nothing covers | The CTO | Take the default of your question when it is easy to undo. If it is not, wait |
| An action in [Standing consents](#standing-consents) | You, inside its limits | Do not ask |
| A paid run with no spend cap in its ticket, or above that cap | The CTO | Do the free preparation only |
| A destructive step (a database reset, an index wipe, a cleanup) on an environment that the CTO uses for checks | The CTO. One passed check does not mean that the CTO is done | Do not do it |
| A login, a third-party screen, or a secret that exists nowhere | A person, after you tried it yourself | Report the exact error and the one step that unblocks it |

## Standing consents

The CTO already said yes to these actions. Do them without a question, and name them in your report. Add a row only with the words of the CTO and the date.

| Action | Limits | The CTO's words |
| --- | --- | --- |
| Remove Docker images that no container uses | Images only. A volume can hold the data of another agent | "clear the docker images as you go, I've already approved that many times" (2026-11-24) |
| Restart Docker on the agent host | Only when it is necessary. First make sure that no other agent has a job in it | "just restart it when needed" (2026-12-02) |
| Publish a canary release of an npm package, to use a change in factory | Never a stable release | "if you need a release to use it for factory repo you can do a canary release, don't do a full stable/latest release until we settle this" (2026-12-01) |
| Use a test key or a factory key that the host already has, in place of a request for a new one | Tests and evals, inside the spend cap of the ticket. Never a production key | "just use the keys you have" (2026-11-26); "just use existing test/factory keys" (2026-11-29) |
| Set up test data in our Atlassian test site | The test site only | "you can go in and setup whatever you need" (2026-12-11) |
| Run a failed job again, or restart a service of the agent host | Fix a flaky test; do not only run it again. For a deploy, run only the newest run again. Restart a service only when it is necessary, and first make sure that no other agent uses it | "rerun what you need, restart what you need, that's not something you should need a CTO to do for you" (2026-12-13); "if it's flaky test you should fix the flake and not just rerun it" (2026-12-12) |

## Merge

- After `factory check` passed and the PR is open, run `gh pr merge <n> --squash --auto` once. GitHub merges the PR when its Merge gate is green (the CTO, 2026-12-22: "yes" to "may GitHub merge a PR by itself when it is approved and green"). `--auto` never replaces `factory check`: the agent host runs the checks, and the gate only verifies them.
- GitHub does not ask for the approval of a code owner in this repository. Turn on `--auto` for a PR that changes a `CODEOWNERS` path only after a code owner approved it. A later push needs a new approval, so turn it off before you push.
- Do not use `--auto` for a PR that waits for the CTO in the table, or for a PR that must merge after another one. `gh pr merge <n> --disable-auto` stops it.
- A step after the merge (an install, the Linear issue) is still yours. Subscribe to the PR, and do the step when it merged.
- Hold a merge only when its order is important, for example a cleanup migration that must wait for an earlier deploy. Say what you wait for, and merge when it is done.
- Keep a change to a `CODEOWNERS` path or a guardrail in a small PR of its own. Never use `gh pr merge --admin`.
- An approval of the CTO on a PR is consent for all that the PR needs from a person. Before you list a PR for the CTO, read its reviews (`gh pr view <n> --json reviews`). Do not list an approved PR.
- After a "full go" for a runbook, do each step that an agent is allowed to do: merges on a passed gate, workflow starts, checks. Give the CTO only the steps that need their access, and the gate decisions of the runbook.

## Escalate only a real judgment

Ask the CTO only about a finding that needs their judgment: a security trade-off or a product decision. Settle the others yourself:

- **Fixed in code:** run the critic again. It no longer raises the finding.
- **Contradicts a rule that the repository enforces** (for example the required changeset, ADR-020): dispute it and cite the rule.
- **The PR does not yet meet the goal of its issue:** build the missing part in the PR, also when another issue covers it. Say in the PR which other issue it closes.
- **About behavior that the diff does not change:** it is out of scope. Link or file the follow-up issue, and merge.
- **Restates a choice that the CTO already made:** record the CTO's words in the PR's `## Decisions` list. Do not ask again.

The risk register is a last resort: a real security risk that the implementer, the critic and the arbiter cannot settle, and that a person accepts. One entry for each real risk, in plain words: what can occur, who can do it, and what limits it. Write a design decision of the CTO as a general rule in the docs that critics read, not as a register entry. A capped, test-scoped key that a local check on the agent host gives to branch code is not a risk: change the Security critic rule (a PR that the CTO approves). When the Security critic holds a change because "an agent could store a false pass", add one instruction that the agent verifies the result before it stores the pass, and propose a register entry.

## Record a decision

- The CTO answers in the conversation, and that answer is the decision. The lead writes the CTO's words, quoted and dated, with the question, into the PR's `## Decisions` list, and runs the critic again. The merge gate checks only the proof of work: each critic ran on the exact code and passed.
- Write the new PR text to a file first, then run `gh pr edit <n> --body-file <file>` as a command of its own.
- Never give the CTO a command or a script to run. When the CTO accepts a real security risk, run `factory risk propose` yourself, without a question, and give the CTO only the link of the register PR. A finding that the CTO calls wrong or not a risk, Security too, gets no entry: the `## Decisions` list closes it.

## Ask well

- **Shape.** A question has at most five lines: the question, your recommendation, and the default (what you do with no answer). Give the details only when the CTO asks for them. Put questions that you have at the same time in one message.
- **Words.** Do not use your own short names as if they were terms.
- **Links.** Each PR in a message is a full link, for example `[ctxpipe #766](https://github.com/ctxpipe-ai/ctxpipe/pull/766)`. For a branch with no PR, give the compare link.
- **A step for a person** says what, why and how: numbered steps with links, the expected result, and what to send back. Give these steps each time that you list the item.
- **A reversal.** Before you recommend a reversal of a decision of the CTO, verify the facts that the recommendation depends on: read the docs for the exact operation, or run a short test. Say which facts are not verified.

## Plan for our scale

ctxpipe is small. Plan a rollout with few steps: test on a test org, switch it on, and watch the logs and fix what they show. Do not add fixed waiting periods, strict numeric gates, rules for one org at a time, or fallback paths that hide failures. Ask only the questions whose answer changes the work. A self-hosted stack gets the same change with its next version.

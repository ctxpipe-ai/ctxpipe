# Working with the CTO

These rules tell agents when to act alone and when to ask the CTO. They add to the "Adversarial review" section of the root [AGENTS.md](../../AGENTS.md). The CTO gave each rule after an agent asked too much, too little, or in the wrong form.

## Merge

- Merge a PR yourself when its merge gate passes and its review rules allow it. Do not ask "should I merge?".
- Hold a merge only when its order is important, for example a cleanup migration that must wait for an earlier deploy. Say what you wait for, and merge when it is done. Do not ask again.
- A person reviews a PR only when it changes a guardrail: `CODEOWNERS`, the merge gate, the core AWS stack, or the risk register. Keep such changes in small PRs of their own. Never use `gh pr merge --admin`.
- An approval of the CTO on a PR is consent for all that the PR needs from a person. Before you list a PR for the CTO, read its reviews (`gh pr view <n> --json reviews`). Do not list an approved PR.
- After a "full go" for a runbook, do each step that an agent is allowed to do: merges on a passed gate, workflow starts, checks. Give the CTO only the steps that need their access, and the gate decisions of the runbook.

## Escalate only a real judgment

Ask the CTO only about a finding that needs their judgment: a security trade-off or a product decision. Settle the others yourself:

- **Fixed in code:** run the critic again. It no longer raises the finding.
- **Contradicts a rule that the repository enforces** (for example the required changeset, ADR-020): dispute it and cite the rule.
- **The PR does not yet meet the goal of its issue:** build the missing part in the PR, also when another issue covers it. Say in the PR which other issue it closes.
- **About behavior that the diff does not change:** it is out of scope. Link or file the follow-up issue, and merge.
- **Restates a choice that the CTO already made:** record the CTO's words in the PR's `## Decisions` list. Do not ask again.

The risk register is a last resort: a real security risk that the implementer, the critic and the arbiter cannot settle, and that a person accepts. One entry for each real risk, in plain words: what can occur, who can do it, and what limits it. Write a design decision of the CTO as a general rule in the docs that critics read, not as a register entry. A capped, test-scoped key that a local check on the agent host gives to branch code is not a risk: change the Security critic rule (a PR that the CTO approves). When the Security critic holds a change because "an agent could store a false pass", add one instruction that the agent verifies the result before it stores the pass, and propose a register entry. Ask before you run `factory risk propose`.

## Record a decision

- The CTO answers in the conversation, and that answer is the decision. The lead writes the CTO's words, quoted and dated, with the question, into the PR's `## Decisions` list, and runs the critic again. The merge gate checks only the proof of work: each critic ran on the exact code and passed.
- Write the new PR text to a file first, then run `gh pr edit <n> --body-file <file>` as a command of its own.
- Never give the CTO a command or a script to run. When the CTO accepts a risk, run `factory risk propose` yourself and give the CTO only the link of the register PR.

## Ask well

- Each PR in a message is a full link, for example `[ctxpipe #766](https://github.com/ctxpipe-ai/ctxpipe/pull/766)`. For a branch with no PR, give the compare link.
- Each request for a review, a decision, or a step by a person says what, why, and how: numbered steps with links or exact commands, the expected result, and what to send back. Give these steps each time that you list the item.
- Explain each term in plain words. Do not use your own short names as if they were terms.
- Before you recommend a reversal of a decision of the CTO, verify the facts that the recommendation depends on: read the docs for the exact operation, or run a short test. Say which facts are not verified.
- Before a destructive step (a database reset, an index wipe, a cleanup) on an environment that the CTO uses for checks, ask if the CTO is done with it. One passed check does not mean that the CTO is done.

## Plan for our scale

ctxpipe is small. Plan a rollout with few steps: test on a test org, switch it on, and watch the logs and fix what they show. Do not add fixed waiting periods, strict numeric gates, rules for one org at a time, or fallback paths that hide failures. Ask only the questions whose answer changes the work. A self-hosted stack gets the same change with its next version.

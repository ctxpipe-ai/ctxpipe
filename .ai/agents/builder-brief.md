# Builder brief

A lead copies this template for each builder, fills it in once, and saves it outside the repository. The builder gives the same file to each `factory check` as `--input`, so the Spec critic reads it too. A builder must be able to work from the brief alone.

```md
# <Ticket link>: <title>

**Goal.** What a user or an operator can do after this change, in one or two sentences.

**Done when.** A list of results that a person can check. Name the seams to test.

**Read first.** The files, the ADRs and the notes that matter.

**Limits.** What not to change, and what you do not own.

**Spend cap.** The most that the paid runs of this ticket can cost, or "no paid run".

**Who decides.** You, as `.ai/agents/working-with-the-cto.md` says. Write only what differs for this ticket.

**Checks.** Commit, then run `factory check --repo . --input <this file>` on the agent host. Push only after it passes. CI only looks up the stored results: a check that CI runs again is a defect to report.

**Waiting.** Wait for a long command with its completion notification or Monitor.

**Report.** At most 15 lines: the PR links and their state, the misses of the merge gate, what is left and why.
```

## For the lead

Name in your plan what you do not own, and move side work to a new ticket.

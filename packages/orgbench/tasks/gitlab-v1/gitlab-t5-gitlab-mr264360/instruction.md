## What does this MR do and why?

Adds a `duo_developer_ws` feature flag that runs the Duo Developer flow without a clone. The agent reads, edits, and commits through the `ws` CLI over the REST API instead of a working tree, which saves the clone (and the Gitaly load behind it) on tasks that don't need one.

With the flag enabled for a project:

- `developer/definition.rb` picks the `3.1.0-ws` flow version through `flow_version_resolver`, the same way `recommend_reviewers` switches to `3.1.0-dev`. `^3.0.0` never resolves to it, so only the flag selects it.
- `StartWorkflowService` treats the workload as `coding_environment: :none` (no clone, no `setup_script`), injects the `ws` connection env (`GITLAB_HOST`, `GITLAB_API_PROTOCOL`, `GITLAB_REPO`, `WS_IS_OAUTH2` so `ws` sends the workflow OAuth token as a Bearer credential), and builds `ws` from the workspace repo.

With the flag off nothing changes.

This is experimental--I'm opening it as a draft so we can run it through CEF evals. One thing before it's ready for review: `ws` is built from source in the workload (downloads Go, clones the workspace repo). That's fine for evals, but we should ship a released binary before turning this on anywhere real, like we do for the duo CLI.

References: Earlier spike.

Question: What did the earlier spike do, and how does a separate flag-selected no-clone flow version fit with where the Duo Developer flow definitions and sessions across surfaces are heading?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.

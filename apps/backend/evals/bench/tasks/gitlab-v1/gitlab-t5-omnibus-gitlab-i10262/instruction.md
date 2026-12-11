## Problem

Since GitLab 18.9 bundles Ruby 3.3, long-running Sidekiq processes keep much more memory after bursts of work than on Ruby 3.2. They reach `SIDEKIQ_MEMORY_KILLER_MAX_RSS` sooner and get recycled more often.

Ruby 3.3 deliberately runs fewer major garbage collections. The rule for releasing empty heap pages is unchanged: pages are released only when free slots after GC exceed `total_slots × RUBY_GC_HEAP_FREE_SLOTS_MAX_RATIO`. At Ruby's default ratio of `0.65`, the Ruby 3.3 heap rarely crosses that threshold.

## Proposal

Start Sidekiq workers with `RUBY_GC_HEAP_FREE_SLOTS_MAX_RATIO=0.45` by default, for every deployment type, and let administrators override or disable it.

- **Default, set in one place:** `bin/sidekiq-cluster` passes the variable to each worker it spawns, unless it is already set. Omnibus and CNG both start Sidekiq through `sidekiq-cluster`, so Omnibus, CNG, the Helm charts and GitLab.com all get the same default.
- **Omnibus:** a validated `sidekiq['ruby_gc_heap_free_slots_max_ratio']` setting, plus docs. Invalid values fail `gitlab-ctl reconfigure` instead of being silently ignored by Ruby.
- **CNG and charts:** no image change. Override with `extraEnv`. An empty value keeps Ruby's default.
- **Scope:** Sidekiq only. Puma and other services are unaffected.

## Validation

These tests used a built Omnibus package with 10 Sidekiq processes × `-c 6` and `SIDEKIQ_MEMORY_KILLER_MAX_RSS=2000000`, under synthetic MR lifecycle load plus Code Quality report comparisons. There were three multi-hour A/B runs, with each arm run first at least once.

- Recycles and cluster restarts: 89 / 34 on Ruby's default, compared with 9 / 8 at `0.45`.
- CPU per comparison: unchanged.
- Throughput: no consistent difference. The arm that ran second always did slightly more work, whatever the setting.
- Synthetic bare-Ruby benchmark: about 29% lower final RSS, with about 27% more major GCs and about 2% lower throughput.

## Tasks

- [ ] Both merge requests merged
- [ ] Confirm on a running instance that an empty value (Omnibus `false`, chart `extraEnv: ""`) gives Ruby's default GC behaviour
- [ ] Add version history to the docs once the milestone is known
- [ ] Charts docs: document overriding with `extraEnv`
- [ ] Follow-up: revalidate `0.45` as part of the Ruby 3.4 upgrade

## Workarounds for versions without this change

- Set `RUBY_GC_HEAP_FREE_SLOTS_MAX_RATIO` in `gitlab_rails['env']` (Omnibus) or `extraEnv` (charts). In Omnibus, `gitlab_rails['env']` also applies to Puma.
- Raise `SIDEKIQ_MEMORY_KILLER_MAX_RSS`.

For that Ruby 3.4 upgrade follow-up: what is planned and what has already been done or is still open for the move from Ruby 3.3 to 3.4, so we know what 0.45 would have to be revalidated against?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.

## Summary

Add configuration for the `duo_session_capsules` object storage type, as the earlier chart change did for `agent_plan_content`.

GitLab Duo Agent Platform CI sessions upload a session capsule (a tar of the work the CI job didn't push) so the job that resumes the session can restore it. GitLab added the storage type (`Settings.duo_session_capsules`), and the upload API is in a separate GitLab merge request. The feature is behind the `duo_workflow_session_capsules` flag, which is off by default.

## Why it's needed

With consolidated object storage and no bucket for `duo_session_capsules`, GitLab picks remote storage for capsules with no bucket, so uploads fail with a 500 (`bucket_name is required`). It was reproduced on a local cluster. Local storage isn't an option on the chart, because each pod has its own disk. This blocks `default_enabled: true` for the flag.

## Proposal

Following the `agent_plan_content` change:

- `global.appConfig.duoSessionCapsules` in `values.yaml` (`enabled`, `bucket`, `connection`), with a `_duoSessionCapsules.tpl` template.
- The type in the webservice, Sidekiq, migrations and toolbox configmaps and deployments.
- The docs (`globals.md`, external object storage), the examples, the CI object storage setup, and the specs.

Unlike `agent_plan_content`, capsules are Workhorse-accelerated (`ObjectStoreSettings::WORKHORSE_ACCELERATED_TYPES`), so check the Workhorse side as for artifacts and uploads.

Why does the chart need this bucket for session capsules, how did the earlier `agent_plan_content` change set the pattern, and what design context and open scope lies behind capsule storage for CI sessions?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.

The text below is a merge request description and its review. Why does this change add only a storage location and uploader for Duo session capsules, with the table, API and CI wiring left to separate changes, and what earlier planning and design records led to it?

Adds a `duo_session_capsules` object storage location and the `Ai::DuoWorkflows::SessionCapsuleUploader`.

A session capsule holds the git work a Duo Agent Platform CI job did not push: a git bundle of its commits and a patch of its uncommitted changes. The job uploads it when it ends, and the job that resumes the session restores it, so the work survives the fresh clone. This MR adds only the storage. The table, API and CI wiring follow in separate MRs, so nothing uses the uploader yet.

- The type is in `SUPPORTED_TYPES` and stays Workhorse-accelerated, because CI jobs upload through Workhorse.
- It has its own location rather than reusing `uploads`, whose local path is under `public/`.

Not in this MR:

- Backups: capsules are deliberately left out of the backup tasks. They expire after 30 days, and restoring an old backup would bring back state for sessions that no longer exist.
- Rollout prerequisite: capsules need a bucket. A consolidated install without one has nowhere to write them, and with object storage off they land on the local disk of whichever node received the upload. On a multi-node install or Kubernetes, the job that resumes the session can reach a different node, and a pod restart deletes the file. The feature flag that turns capsules on, added with the API, stays off until a bucket is provisioned.

Follow-ups: Omnibus settings, Charts and CNG settings, provisioning a GitLab.com bucket before the feature flag is enabled, and later Geo replication and storage accounting.

References: related to a work item; a sibling MR for the same issue adds the Workhorse route for capsule uploads; the epic; and the design (ADR 013, multi-surface DAP sessions).

romaneisner: LGTM, just left one comment for you about documentation for a followup. The linked page doesn't mention capsules yet. Could you add that in a followup MR?

Write your answer to `/app/answer.md`, in a few short paragraphs. Cite each source that you used, as a link or a path. If the sources do not hold the answer, write `NO ANSWER` as the first line, and then say what is missing.

---
"@ctxpipe/aws-cdk": minor
---

feature: **Connectors:** The new Buildkite connector mirrors pipelines into a Workspace: one `pipeline.md` file for each pipeline, and one file for each of its latest 25 finished builds. An organization owner or admin connects it with an API access token that has only `read_pipelines` and `read_builds`.

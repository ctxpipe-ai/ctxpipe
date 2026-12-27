---
"@ctxpipe/aws-cdk": minor
---

feature: **GitLab connector:** ctxpipe reads the private repositories of your organization on gitlab.com. An owner or admin pastes an access token with the scopes `read_api` and `read_repository`. A push starts the indexing. It also mirrors the merged merge requests, the issues and the epics of the projects and groups that you select, and links them to the code. Self-managed GitLab does not work yet.

---
"@ctxpipe/aws-cdk": minor
---

feature: **GitHub:** ctxpipe mirrors the issues of each linked repository into the Workspace, one file for each issue at `github/issues/<owner>/<repo>/<number>.md`, as it mirrors closed pull requests. When you link a repository, ctxpipe copies its 200 most recently updated issues. A renamed or moved repository keeps its mirrors under the new name. The pull request mirror shortens the comments of bots to their signal, with a link to the original. Action: give the GitHub App the repository permission **Issues: Read-only** and subscribe it to the **Issues** event. Then the owner of each installation must accept the change. Until then, ctxpipe mirrors no issues, and the rest works.

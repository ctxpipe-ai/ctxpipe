---
"@ctxpipe/aws-cdk": patch
---

fix: The knowledge plane now links a GitHub issue or pull request to each item that its text names with `#123`, `GH-123` or `owner/repo#123`, not only with a full URL. A bare `#123` or `GH-123` names an item of the repository of the file, so a chat thread gets no link from it. A reference in code, a hex color and a URL fragment make no link. The projection version 17 rebuilds the knowledge plane of each Workspace on its next run; the rebuild embeds no text again.

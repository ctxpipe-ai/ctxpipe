---
"@ctxpipe/aws-cdk": patch
---

improvement!: **GitHub:** To attach a GitHub installation, a user needs a linked GitHub account that can see it, or authorizes the GitHub App one time. ctxpipe makes no account link for that authorization. Breaking: `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` must be the client ID and secret of the GitHub App in `GITHUB_APP_ID`, and the App must list the callback URL `{AUTH_BASE_URL}/.auth/api/v1/auth/callback/github`. For Workspace writes, the App also needs **Contents** and **Pull requests** set to **Read and write**.

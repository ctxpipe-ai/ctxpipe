---
"@ctxpipe/aws-cdk": minor
---

feature: **GitHub:** The optional settings `GITHUB_WEB_URL` and `GITHUB_REDIRECT_URI` let a forwarder serve the GitHub pages of the App of the deployment and its OAuth callback. Set both or neither. Without them, ctxpipe uses `https://github.com` and `{AUTH_BASE_URL}/.auth/api/v1/auth/callback/github`.

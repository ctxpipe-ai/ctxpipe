---
"@ctxpipe/aws-cdk": patch
---

fix: **Plain git sources:** ctxpipe extracts knowledge from a public repository on gitlab.com. GitLab redirects a URL with no `.git`, and ctxpipe refused the redirect.

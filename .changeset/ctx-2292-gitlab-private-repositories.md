---
"@ctxpipe/aws-cdk": patch
---

fix: **Plain git sources:** ctxpipe extracts knowledge from a public repository on gitlab.com. GitLab redirects a URL with no `.git`, and ctxpipe refused the redirect. The parts of a GitLab connector for private repositories are also in this version, but the connector is not in the catalog yet.

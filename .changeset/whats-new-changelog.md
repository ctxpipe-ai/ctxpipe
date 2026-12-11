---
"@ctxpipe/aws-cdk": minor
---

feature: The side navigation has a "What's new" link under Docs. It opens the weekly changelog of the docs site in a new tab. A dot shows on the link when the app has a changelog entry that is newer than the last one this browser opened, and a click clears the dot. The app reads the date of the newest entry at build time, so it sends no request to another host, and a self-hosted deployment follows the entries of its own version. With no published entry, the app shows no link.

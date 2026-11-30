---
"@ctxpipe/aws-cdk": patch
---

improvement: On the knowledge plane, the first page of a `read_file` of a unit now gives `linksTo` and `linkedFrom`: the units that it links to and the units that link to it, such as a later issue or pull request that names it. Each list has at most 10 units, newest first. The links use only the response budget that the lines of the page leave, so a read that fit before still fits.

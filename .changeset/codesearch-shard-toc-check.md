---
"@ctxpipe/aws-cdk": patch
---

fix: the codesearch shard check reads the table of contents of a Zoekt shard as Zoekt does. It refuses a shard where a section tag occurs more than once, and a metadata section of a kind that Zoekt does not read. A search returns only the files of the repositories that it searched.

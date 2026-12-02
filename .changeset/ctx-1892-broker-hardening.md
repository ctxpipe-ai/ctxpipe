---
"@ctxpipe/aws-cdk": patch
---

fix: The code search service runs each git command on an explicit repository, with no hook and only the HTTP and HTTPS transports, and it reads each file that an indexer job wrote as hostile data. It checks that each Zoekt shard names its own repository before it installs the shard.

---
"@ctxpipe/aws-cdk": patch
---

fix: The first index of a very large repository now finishes. Before this change, the clone could download the full history of the repository, and the ingestion failed while the download continued. During that time, the other repositories of the instance waited. Now the clone downloads only the commits that it needs, and an abandoned clone stops within about one minute.

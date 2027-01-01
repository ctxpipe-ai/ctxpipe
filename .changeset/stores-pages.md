---
"@ctxpipe/aws-cdk": patch
---

fix: **Ingestion:** the step that finds data stores and infrastructure now works in small pages and keeps each decision, so a large repository no longer uses up its time limit and ends as partial.

---
"@ctxpipe/aws-cdk": patch
---

improvement: Ingestion no longer reads the `<!-- ctxpipe:human -->` and `<!-- /ctxpipe:human -->` markers. They are plain HTML comments now, and a file that holds them does not stop ingestion. The next run can change or delete the text between the markers in a file that a source owns alone. To keep your own text in an extracted file, remove `generated_by` from the file.

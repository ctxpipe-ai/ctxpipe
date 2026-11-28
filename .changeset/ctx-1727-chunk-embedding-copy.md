---
"@ctxpipe/aws-cdk": patch
---

fix: The first hydrate of a large Workspace no longer stalls when it activates its knowledge chunks. A new chunk now gets the embedding of an old chunk with the same hash when it is inserted, and the delete of gone chunks reads only the chunks of their units. Before this change, the time grew with the square of the chunk count: about 100,000 new chunks held the hydrate for hours.

---
"@ctxpipe/aws-cdk": patch
---

fix: **Organizations:** the delete of an organization covers each table of the database, its sandboxes and its workflow runs; the worker runs it after the organization is gone, and a deploy starts again a delete that did not end. The delete of a Workspace also deletes the change records of its chats.

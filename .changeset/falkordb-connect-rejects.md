---
"@ctxpipe/aws-cdk": patch
---

fix: When the graph store accepts the connection and then closes it before the first reply, the backend now fails the graph connect and retries on the next call. Before, the connect never finished, so each graph read and write waited on it, and the backend logged an unhandled error.

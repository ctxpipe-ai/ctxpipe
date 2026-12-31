---
"@ctxpipe/aws-cdk": patch
---

fix: **Confluence:** ctxpipe encrypts the Forge API token, the Forge app-system token and the Atlassian OAuth client secret of a Confluence connection in the database, as for the other connectors. The backend encrypts the values that are already stored 15 minutes after it starts, and deletes their copies in old workflow results.

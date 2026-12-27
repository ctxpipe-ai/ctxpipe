---
"@ctxpipe/aws-cdk": minor
---

feature: **Connectors:** Azure DevOps syncs the work items and the wiki pages of selected projects into a Workspace. A self-hosted deployment needs its own app registration in Microsoft Entra ID: set `MICROSOFT_ENTRA_CLIENT_ID` and `MICROSOFT_ENTRA_CLIENT_SECRET` in Compose, or `microsoftEntraClientId` and `microsoftEntraClientSecret` in `connectorSecrets`.

---
"@ctxpipe/aws-cdk": minor
---

feature: **Connectors:** Microsoft Teams saves a thread into a Workspace when a person mentions the ctxpipe app in it. A self-hosted deployment needs its own Microsoft Entra app, Azure Bot and Teams app package: set `MICROSOFT_ENTRA_CLIENT_ID`, `MICROSOFT_ENTRA_CLIENT_SECRET` and `MICROSOFT_TEAMS_BOT_TENANT_ID` in Compose, or `microsoftEntraClientId`, `microsoftEntraClientSecret` and `microsoftTeamsBotTenantId` in `connectorSecrets`.

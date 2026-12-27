---
"@ctxpipe/aws-cdk": minor
---

feature: **Connectors:** Connect Jira Cloud and mirror the issues of selected projects into a Workspace: fields, comments and attachments. A pull request that names an issue key links to the issue in the graph. To offer your own Jira Forge app to each connection, set `JIRA_FORGE_INSTALL_URL` (`connectorSecrets.jiraForgeInstallUrl` on AWS CDK). The first start after the upgrade builds the knowledge graph of each Workspace again.

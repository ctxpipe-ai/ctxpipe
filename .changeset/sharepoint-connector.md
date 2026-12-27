---
"@ctxpipe/aws-cdk": minor
---

feature: **Connectors:** SharePoint syncs the published pages and the text of the documents of selected sites into a Workspace. ctxpipe can read only the sites that a SharePoint administrator grants to it. A self-hosted deployment uses the same app registration in Microsoft Entra ID as Azure DevOps: add the delegated permission `Sites.Selected` of Microsoft Graph, and the callback `{AUTH_BASE_URL}/api/v1/integrations/sharepoint/callback`.

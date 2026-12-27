---
"@ctxpipe/aws-cdk": minor
---

feature: **Connectors:** SharePoint syncs the published pages and the text of the documents of the sites that a SharePoint administrator grants to ctxpipe into a Workspace. A self-hosted deployment adds the delegated permission `Sites.Selected` of Microsoft Graph and the callback `{AUTH_BASE_URL}/api/v1/integrations/sharepoint/callback` to its app registration in Microsoft Entra ID.

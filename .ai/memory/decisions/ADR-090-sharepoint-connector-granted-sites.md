# ADR-090: SharePoint connector for sites that an administrator grants

**Status:** Proposed (the owner evaluates it in a preview before the merge) | **Date:** 2026-12-28 | **Tags:** connectors, sharepoint, microsoft-graph, microsoft-entra, oauth, security, git, workspace-sources

Tickets: [CTX-2296](https://linear.app/ctxpipe/issue/CTX-2296), [CTX-2288](https://linear.app/ctxpipe/issue/CTX-2288).

## Context

Companies that use Microsoft 365 keep their specifications and policies in SharePoint: as site pages, and as files in document libraries. The connector uses Workspace sources ([ADR-050](ADR-050-workspace-sources-config-file.md)), the asset rules of [ADR-028](ADR-028-git-native-connector-assets.md), and the Microsoft Entra sign-in of [ADR-089](ADR-089-azure-devops-connector-entra-sign-in.md).

Facts from the documentation of Microsoft (read 2026-12-28):

- `Sites.Selected` gives no site until an administrator grants one. It exists as an application and as a delegated permission. For the delegated one, "both the application and user permissions are calculated and then intersected" ([overview](https://learn.microsoft.com/en-us/graph/permissions-selected-overview)). The delegated one needs no admin consent by default, and the application one does ([reference](https://learn.microsoft.com/en-us/graph/permissions-reference)).
- The grant is `POST /sites/{id}/permissions`. Its caller needs `Sites.FullControl.All` and an administrator role ([create permission](https://learn.microsoft.com/en-us/graph/api/site-post-permissions?view=graph-rest-1.0)).
- An application permission needs an admin consent with `/.default`, which asks for all permissions of the app. The `tenant` value of that callback must not be trusted ([admin consent](https://learn.microsoft.com/en-us/entra/identity-platform/v2-admin-consent)).
- The site search does not support `Sites.Selected` ([search](https://learn.microsoft.com/en-us/graph/api/site-search?view=graph-rest-1.0)). A site can be read by its address ([get by path](https://learn.microsoft.com/en-us/graph/api/site-getbypath?view=graph-rest-1.0)).
- The references of the endpoints for sites, pages and drives name `Sites.Read.All` or `Files.Read`, and not `Sites.Selected` ([pages](https://learn.microsoft.com/en-us/graph/api/sitepage-list?view=graph-rest-1.0), [drives](https://learn.microsoft.com/en-us/graph/api/drive-list?view=graph-rest-1.0)). No page says that they refuse it.
- The list of pages is not documented with content. One page gives it with `$expand=canvasLayout` ([get page](https://learn.microsoft.com/en-us/graph/api/sitepage-get?view=graph-rest-1.0)).
- The conversion with `format=html` takes only Loop, Fluid and Whiteboard files, at most 2 MB ([formats](https://learn.microsoft.com/en-us/graph/api/driveitem-get-content-format?view=graph-rest-1.0)).
- The delta query is documented for the root of a drive. It gives no path of an item. A `410` asks for a new full list ([delta](https://learn.microsoft.com/en-us/graph/api/driveitem-delta?view=graph-rest-1.0)).
- A download is a redirect to a URL that needs no token and ends after minutes ([content](https://learn.microsoft.com/en-us/graph/api/driveitem-get-content?view=graph-rest-1.0)). The hosts of SharePoint are `*.sharepoint.com` and `*.svc.ms` ([endpoints](https://learn.microsoft.com/en-us/microsoft-365/enterprise/urls-and-ip-address-ranges?view=o365-worldwide)).
- One person can send 3,000 requests in five minutes. A `429` and a `503` both have `Retry-After` ([throttling](https://learn.microsoft.com/en-us/sharepoint/dev/general-development/how-to-avoid-getting-throttled-or-blocked-in-sharepoint-online)).

## Decision

1. **`Sites.Selected` as a delegated permission.** ctxpipe reads a site only when an administrator granted it to the app and the connected person can open it. ctxpipe never asks for all sites. The sign-in module of ADR-089 gives the token, with no change to the module.
2. **The tenant comes from the ID token of the sign-in.** No route takes a tenant id. So a member of another organization cannot name a tenant and read its sites. Two organizations of one tenant share the grants of the app, but each one reads only what its own person can open.
3. **One Entra app for all connectors of Microsoft products.** Each sign-in names only the permissions of its connector, so a SharePoint customer is not asked for Azure DevOps or Teams permissions. An admin who approves the whole app registration at once approves all its permissions. To confirm on a real tenant.
4. **Scope: at most 25 sites, each with its pages, its document libraries, or both.** A library can have one folder. A person pastes the address of a site, because Microsoft gives no list of the granted ones. Without a grant, the editor shows the application id and what an administrator must do. The ids go into request paths, so the schema allows only their exact form. The adapter reads a library only when the list of its site has it. The hosts of personal OneDrive folders are refused.
5. **Files:** `sharepoint/sites/<site>--<id>/pages/<title>--<id>/index.md` with `assets/`, and `sharepoint/sites/<site>--<id>/documents/<library>--<hash>/<folders>/<name>--<id>.md`. In the graph, a page is a `Page` and a file is a `Document`. An Office file has two addresses, one with an id and one with its folders. The front matter has both, so a link with each of them is an edge.
6. **`ctxpipe-convert` gives the text of Word, PowerPoint, Excel, PDF and HTML files** ([ADR-066](ADR-066-knowledge-content-in-clickhouse.md)). It runs as its own process with limits for the memory, the time and the unpacked size. A file has at most 25 MiB. A file with no text gets its metadata, its link and the reason. The images in a document are not copied. A new file that a sync cannot read gets its metadata and its link too, and the next sync tries again.
7. **Only published pages.** While a person edits a page, its last published copy stays, also when the draft has a new title. The sync checks the state again in the answer that has the content.
   **Images of a page:** the ids of the file come from the web part, and a person who edits the page can write each id there. So ctxpipe reads the file entry first. It copies the file only when Microsoft says that it is an image, when it is in the Site Assets of the site or in a library that the source selects with all its folders, and when its bytes are a PNG, a JPEG, a GIF or a WebP. An image in a text is a `div` with `data-` attributes, which Microsoft does not document.
8. **Read only what changed.** Each part of a site has a checkpoint in the connection, with a hash of its files in the repository, as in ADR-089. For a library, the delta query tells whether something changed, and which files. When something did, a full list gives the folder tree, because a folder with a new name moves its files and the delta does not name them. The checkpoint has a hash of the folders, so that the sync reads the files of a renamed folder again and writes their new addresses. For pages, the list gives the time of the last change.
9. **Downloads:** Graph gets the token, and the host of the file does not. ctxpipe follows one redirect, only to `*.sharepoint.com` and `*.svc.ms`. No error names the URL, and the telemetry has no query and no site name.
10. **A list that does not come to its end deletes nothing.** This includes a list whose next page is refused, and a list above 128 MiB or one hour. That limit is a size and a time, and not a count. ctxpipe does not use the part of a list that it read, because a file without its folders has no place. The source then says that the list is too large. An empty list for content that has files counts as lost access, as in ADR-089. A lost site, or a lost part of it, keeps its files. After three sync cycles, the source shows the reason, and the other parts still sync.
11. **Limits by size:** 64 MiB of text for the pages, and for each library, of a site. The newest content stays, and `index.md` says that content is missing. One sync reads at most 128 MiB of new text, for at most one hour. A rate limit or such a limit in the middle keeps what was read, and the next sync continues.
12. **Daily sync and Sync now, no Graph subscription.** A subscription ends and needs a renewal job. The daily sync finds the same changes.
13. **No raise of `KNOWLEDGE_PROJECTION_CODE_VERSION`.** The variant of a stored file holds whether the Workspace has a SharePoint source, as in ADR-086, decision 14.

## Alternatives not taken

- **`Sites.Selected` as an application permission:** the sync would not depend on a person. But the binding of a tenant then needs its own proof of an administrator, and two organizations of one tenant could read the sites of each other.
- **`Sites.Read.All`:** Microsoft documents it for each endpoint, but it opens each site of the person.
- **The conversion of Microsoft to PDF, and then the text of the PDF:** the limit is 2 MB, and a PDF loses the headings.

## Consequences

- Everyone who can read a Workspace can read its selected sites. The setup, the scope editor, and the docs say so.
- When the connected person leaves the company, another person of the tenant must reconnect.
- The last file of a library that is deleted in SharePoint stays in the repository until a person changes the source.
- To confirm on a real tenant: that the page endpoints accept a site grant, the ids of an image in a web part and in a text, the address of the Site Assets, the state `published` in the list of pages, and the consent screen of an app with permissions for more than one product. When the pages are refused, the documents still sync, and the source shows it.

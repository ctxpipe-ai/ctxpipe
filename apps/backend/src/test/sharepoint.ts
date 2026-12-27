import { readFileSync } from "node:fs"

import { HttpResponse, http, type HttpResponseResolver } from "msw"

/**
 * A SharePoint and a Microsoft Entra that msw serves, with the answers of the
 * documentation of Microsoft Graph (ADR-090). Each test changes the fields.
 */
export const SP_TENANT = "aaaaaaaa-bbbb-4ccc-8ddd-000000000001"
export const SP_OTHER_TENANT = "aaaaaaaa-bbbb-4ccc-8ddd-000000000002"
export const SP_PERSON = "aaaaaaaa-bbbb-4ccc-8ddd-000000000003"
export const SP_CLIENT_ID = "aaaaaaaa-bbbb-4ccc-8ddd-00000000000c"

const COLLECTION = "11111111-2222-4333-8444-00000000000a"
const WEB = "11111111-2222-4333-8444-00000000000b"
export const HANDBOOK = `acme.sharepoint.com,${COLLECTION},${WEB}`
export const POLICIES =
  "acme.sharepoint.com,11111111-2222-4333-8444-00000000000c,11111111-2222-4333-8444-00000000000d"
export const LIBRARY = "b!AcmeHandbookDocumentsLibrary"
const ROOT = "01ACMEROOT00"
const ASSETS_LIST = "22222222-2222-4333-8444-00000000000a"

const ASSETS_DRIVE = "b!AcmeHandbookSiteAssetsLibrary"
const imageItemId = (key: string) => `01IMAGE${key.slice(-5).toUpperCase()}`
/** The smallest bytes that are a PNG for ctxpipe. */
export const png = (size = 16) => {
  const bytes = Buffer.alloc(size)
  bytes.write("\x89PNG", "latin1")
  return bytes
}

export const fixture = (name: string) =>
  readFileSync(
    new URL(`../knowledge-plane/fixtures/convert/${name}`, import.meta.url),
  )

type FakeFile = {
  name: string
  /** The id of its folder. The top of the library without it. */
  parent?: string
  isFolder?: boolean
  bytes?: Buffer
  /** The size that the list gives, when it is not the size of `bytes`. */
  size?: number
  changed?: string
}
type FakeImage = {
  bytes: Buffer
  /** The folder of its library. The Site Assets without it. */
  folder?: string
  mimeType?: string
  drive?: string
}
type FakePage = {
  title: string
  changed: string
  level?: string
  /** The level that only the page itself gives, and not the list. */
  ownLevel?: string
  webparts: Array<Record<string, unknown>>
}

/** An image web part, as Microsoft Graph gives it. */
export const imagePart = (
  uniqueid: string,
  over: { siteid?: string } = {},
) => ({
  "@odata.type": "#microsoft.graph.standardWebPart",
  id: "part-image",
  webPartType: "d1d91016-032f-456d-98a4-721247c305e8",
  data: {
    title: "Image",
    serverProcessedContent: {
      searchablePlainTexts: [{ key: "captionText", value: "The on-call flow" }],
      links: [],
      imageSources: [
        { key: "imageSource", value: "/sites/handbook/SiteAssets/Flow.png" },
      ],
      customMetadata: [
        {
          key: "imageSource",
          value: {
            siteid: over.siteid ?? COLLECTION,
            webid: WEB,
            listid: ASSETS_LIST,
            uniqueid,
          },
        },
      ],
    },
  },
})
export const textPart = (innerHtml: string) => ({
  "@odata.type": "#microsoft.graph.textWebPart",
  id: "part-text",
  innerHtml,
})

export function fakeSharePoint() {
  const state = {
    accessToken: "secret-access-1",
    issued: 1,
    refusal: null as string | null,
    tenantId: SP_TENANT,
    accountId: SP_PERSON,
    scope: "https://graph.microsoft.com/Sites.Selected profile openid",
    authorizations: [] as Array<string | null>,
    /** The sites that an administrator granted. */
    sites: new Map([
      [HANDBOOK, { name: "Handbook", path: "sites/handbook" }],
      [POLICIES, { name: "Policies", path: "sites/policies" }],
    ]),
    /** The document libraries of the Handbook site. */
    libraries: [{ id: LIBRARY, name: "Documents" }],
    files: new Map<string, FakeFile>(),
    /** Files that left the library, for the delta query. */
    deleted: new Set<string>(),
    /** The ids that the next delta with a token gives. */
    changed: new Set<string>(),
    isDeltaExpired: false,
    pageSize: 200,
    pages: new Map<string, FakePage>(),
    images: new Map<string, FakeImage>(),
    /** Where Microsoft Graph sends a download. */
    downloadHost: "acme.sharepoint.com",
    /** The requests, as the path after `/v1.0`. */
    requests: [] as string[],
    failures: [] as Array<{
      match: RegExp
      status: number
      retryAfter?: string
      /** Answer the first requests well. */
      after?: number
    }>,
  }

  const idToken = () =>
    [
      { alg: "none" },
      {
        aud: SP_CLIENT_ID,
        tid: state.tenantId,
        oid: state.accountId,
        name: "Robin Lee robin@example.com",
      },
    ]
      .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
      .join(".")

  const noAccess = () =>
    HttpResponse.json(
      { error: { code: "accessDenied", message: "robin@example.com" } },
      { status: 403 },
    )
  const api =
    (resolver: HttpResponseResolver): HttpResponseResolver =>
    async (info) => {
      const url = new URL(info.request.url)
      const line = decodeURIComponent(url.pathname.replace(/^\/v1\.0/, ""))
      state.requests.push(line)
      if (
        info.request.headers.get("authorization") !==
        `Bearer ${state.accessToken}`
      )
        return HttpResponse.json(
          { error: { code: "InvalidAuthenticationToken" } },
          { status: 401 },
        )
      const failure = state.failures.find(({ match }) => match.test(line))
      if (failure && failure.after) failure.after -= 1
      else if (failure)
        return HttpResponse.json(
          { error: { code: "activityLimitReached", message: line } },
          {
            status: failure.status,
            headers: { "retry-after": failure.retryAfter ?? "0.01" },
          },
        )
      return resolver(info)
    }

  const graph = "https://graph.microsoft.com/v1.0"
  const siteJson = (id: string) => {
    const site = state.sites.get(id)
    return site
      ? HttpResponse.json({
          id,
          displayName: site.name,
          name: site.name,
          webUrl: `https://acme.sharepoint.com/${site.path}`,
        })
      : noAccess()
  }
  const itemJson = (id: string) => {
    if (id === ROOT)
      return { id, name: "root", root: {}, folder: { childCount: 1 } }
    const file = state.files.get(id)
    if (!file || state.deleted.has(id))
      return { id, deleted: { state: "deleted" } }
    const isOffice = /\.(?:docx|pptx|xlsx)$/.test(file.name)
    return {
      id,
      name: file.name,
      size: file.size ?? file.bytes?.byteLength ?? 0,
      webUrl: isOffice
        ? `https://acme.sharepoint.com/sites/handbook/_layouts/15/Doc.aspx?sourcedoc=%7B${sourceDoc(id)}%7D&file=${encodeURIComponent(file.name)}&action=default&mobileredirect=true`
        : `https://acme.sharepoint.com/sites/handbook/Shared%20Documents/${encodeURIComponent(file.name)}`,
      createdDateTime: "2026-11-01T08:00:00Z",
      lastModifiedDateTime: file.changed ?? "2026-11-05T08:00:00Z",
      lastModifiedBy: {
        user: { displayName: "Sam Park", email: "sam@example.com" },
      },
      parentReference: { driveId: LIBRARY, id: file.parent ?? ROOT },
      "@microsoft.graph.downloadUrl":
        "https://acme.sharepoint.com/download?tempauth=secret-download",
      ...(file.isFolder ? { folder: { childCount: 1 } } : { file: {} }),
    }
  }
  const redirect = (key: string) =>
    new HttpResponse(null, {
      status: 302,
      headers: {
        location: `https://${state.downloadHost}/sites/handbook/_layouts/15/download.aspx?key=${key}&tempauth=secret-download`,
      },
    })
  const pageJson = ([id, page]: [string, FakePage], full: boolean) => ({
    "@odata.type": "#microsoft.graph.sitePage",
    id,
    name: `${page.title.replaceAll(" ", "-")}.aspx`,
    title: page.title,
    webUrl: `https://acme.sharepoint.com/sites/handbook/SitePages/${page.title.replaceAll(" ", "-")}.aspx`,
    createdDateTime: "2026-11-01T08:00:00Z",
    lastModifiedDateTime: page.changed,
    lastModifiedBy: {
      user: { displayName: "Sam Park", email: "sam@example.com" },
    },
    publishingState: {
      level: (full && page.ownLevel) || (page.level ?? "published"),
      versionId: "1.0",
    },
    ...(full && {
      canvasLayout: {
        horizontalSections: [
          {
            layout: "oneColumn",
            id: "1",
            columns: [{ id: "1", width: 12, webparts: page.webparts }],
          },
        ],
        verticalSection: null,
      },
    }),
  })

  const handlers = [
    http.post(
      "https://login.microsoftonline.com/:tenant/oauth2/v2.0/token",
      () => {
        if (state.refusal)
          return HttpResponse.json(
            { error: state.refusal, error_description: "robin@example.com" },
            { status: 400 },
          )
        state.issued += 1
        state.accessToken = `secret-access-${state.issued}`
        return HttpResponse.json({
          token_type: "Bearer",
          access_token: state.accessToken,
          refresh_token: `secret-refresh-${state.issued}`,
          id_token: idToken(),
          expires_in: 4000,
          scope: state.scope,
        })
      },
    ),
    http.get(
      `${graph}/sites/:id/drives`,
      api(({ params }) =>
        state.sites.has(String(params.id))
          ? HttpResponse.json({
              value:
                params.id === HANDBOOK
                  ? [
                      ...state.libraries.map((library) => ({
                        ...library,
                        driveType: "documentLibrary",
                        webUrl:
                          "https://acme.sharepoint.com/sites/handbook/Shared%20Documents",
                      })),
                    ]
                  : [],
            })
          : noAccess(),
      ),
    ),
    http.get(
      `${graph}/sites/:id/pages/microsoft.graph.sitePage`,
      api(({ request }) => {
        const start = Number(new URL(request.url).searchParams.get("skip"))
        const all = [...state.pages]
        const end = start + state.pageSize
        return HttpResponse.json({
          value: all.slice(start, end).map((page) => pageJson(page, false)),
          ...(end < all.length && {
            "@odata.nextLink": `${graph}/sites/${HANDBOOK}/pages/microsoft.graph.sitePage?skip=${end}`,
          }),
        })
      }),
    ),
    http.get(
      `${graph}/sites/:id/pages/:page/microsoft.graph.sitePage`,
      api(({ params }) => {
        const id = String(params.page)
        const page = state.pages.get(id)
        return page
          ? HttpResponse.json(pageJson([id, page], true))
          : HttpResponse.json({}, { status: 404 })
      }),
    ),
    http.get(
      `${graph}/sites/:id/lists/:list/items/:item/driveItem`,
      api(({ params }) => {
        const key = String(params.item)
        const image = state.images.get(key)
        return image
          ? HttpResponse.json({
              id: imageItemId(key),
              webUrl: `https://acme.sharepoint.com/sites/handbook/${image.folder ?? "SiteAssets"}/flow.png`,
              file: { mimeType: image.mimeType ?? "image/png" },
              parentReference: { driveId: image.drive ?? ASSETS_DRIVE },
            })
          : HttpResponse.json({}, { status: 404 })
      }),
    ),
    http.get(
      `${graph}/drives/:drive/root/children`,
      api(() =>
        HttpResponse.json({
          value: [...state.files]
            .filter(([, file]) => !file.parent)
            .map(([id]) => itemJson(id)),
        }),
      ),
    ),
    http.get(
      `${graph}/drives/:drive/root/delta`,
      api(({ request }) => {
        const query = new URL(request.url).searchParams
        const token = query.get("token")
        if (token && state.isDeltaExpired)
          return HttpResponse.json(
            { error: { code: "resyncChangesApplyDifferences" } },
            { status: 410 },
          )
        const all = token
          ? state.changed.size
            ? [ROOT, ...state.changed]
            : []
          : [ROOT, ...state.files.keys()].filter((id) => !state.deleted.has(id))
        const start = Number(query.get("skip"))
        const end = start + state.pageSize
        return HttpResponse.json({
          value: all.slice(start, end).map(itemJson),
          ...(end < all.length
            ? {
                "@odata.nextLink": `${graph}/drives/${LIBRARY}/root/delta?skip=${end}`,
              }
            : {
                "@odata.deltaLink": `${graph}/drives/${LIBRARY}/root/delta?token=next`,
              }),
        })
      }),
    ),
    http.get(
      `${graph}/drives/:drive/items/:item/content`,
      api(({ params }) => redirect(String(params.item))),
    ),
    // `/sites/{id}` and `/sites/{host}:/{path}`.
    http.get(
      `${graph}/sites/*`,
      api(({ request }) => {
        const path = decodeURIComponent(
          new URL(request.url).pathname.replace("/v1.0/sites/", ""),
        )
        const id = [...state.sites].find(
          ([siteId, site]) =>
            siteId === path || `acme.sharepoint.com:/${site.path}` === path,
        )?.[0]
        return siteJson(id ?? "")
      }),
    ),
    http.get(
      "https://:host/sites/handbook/_layouts/15/download.aspx",
      (info) => {
        state.authorizations.push(info.request.headers.get("authorization"))
        const key = new URL(info.request.url).searchParams.get("key") ?? ""
        const bytes =
          state.files.get(key)?.bytes ??
          [...state.images].find(([id]) => imageItemId(id) === key)?.[1].bytes
        return bytes
          ? HttpResponse.arrayBuffer(new Uint8Array(bytes).buffer)
          : new HttpResponse(null, { status: 404 })
      },
    ),
  ]
  return { state, handlers }
}

/** The id that the URL of an Office file has. */
const sourceDoc = (itemId: string) =>
  `33333333-2222-4333-8444-${Buffer.from(itemId).toString("hex").slice(-12)}`

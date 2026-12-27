import { HttpResponse, http } from "msw"
import { setupServer } from "msw/node"
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest"

import { GOOGLE_DRIVE_MIME_TYPES } from "../../domain/workspace-sources/providers/google-drive.js"
import {
  exportGoogleDriveFile,
  GoogleDriveUnauthorizedError,
  getGoogleDriveAccount,
  getGoogleDriveFile,
} from "./client.js"

const FILE_URL = "https://www.googleapis.com/drive/v3/files/:id"
const EXPORT_URL = `${FILE_URL}/export`
const ID = "1AbcDEFghi01"

const file = {
  id: ID,
  name: "Launch plan",
  mimeType: GOOGLE_DRIVE_MIME_TYPES.document,
  createdTime: "2026-10-01T08:00:00.000Z",
  modifiedTime: "2026-10-14T08:00:00.000Z",
  trashed: false,
  capabilities: { canDownload: true },
}

const failure = (status: number, reason: string) =>
  HttpResponse.json(
    { error: { code: status, message: "Launch plan", errors: [{ reason }] } },
    { status },
  )

const server = setupServer()

/** Settles a call while the fake clock runs through its waits. */
async function settle<T>(call: Promise<T>) {
  const result = call.then(
    (value) => ({ value }),
    (error: Error) => ({ error }),
  )
  await vi.runAllTimersAsync()
  return result
}

describe("Google Drive client", () => {
  beforeAll(() => server.listen({ onUnhandledFrame: "error" }))
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
  })
  afterEach(() => {
    vi.useRealTimers()
    server.resetHandlers()
  })
  afterAll(() => server.close())

  it("reads a file, also from a shared drive", async () => {
    server.use(
      http.get(FILE_URL, ({ request }) => {
        expect(request.headers.get("authorization")).toBe("Bearer token-1")
        expect(new URL(request.url).searchParams.get("supportsAllDrives")).toBe(
          "true",
        )
        return HttpResponse.json(file)
      }),
    )
    expect(await getGoogleDriveFile("token-1", ID)).toMatchObject({
      id: ID,
      name: "Launch plan",
    })
  })

  it.each([
    ["deleted", () => failure(404, "notFound"), "it is deleted"],
    [
      "not picked for the app",
      () => failure(403, "appNotAuthorizedToFile"),
      "not shared with ctxpipe",
    ],
    [
      "not shared any more",
      () => failure(403, "insufficientFilePermissions"),
      "not shared with ctxpipe",
    ],
    [
      "in the trash",
      () => HttpResponse.json({ ...file, trashed: true }),
      "trash",
    ],
    [
      "closed for downloads",
      () =>
        HttpResponse.json({ ...file, capabilities: { canDownload: false } }),
      "does not allow downloads",
    ],
    [
      "another file type",
      () => HttpResponse.json({ ...file, mimeType: "application/pdf" }),
      "not a file of Google Docs, Google Slides or Google Sheets",
    ],
  ])("says why it cannot read a file that is %s", async (_, answer, text) => {
    server.use(http.get(FILE_URL, answer))
    expect(await getGoogleDriveFile("token-1", ID)).toEqual({
      missing: expect.stringContaining(text),
    })
  })

  it("does not say that a file is missing when the Drive API is off", async () => {
    server.use(http.get(FILE_URL, () => failure(403, "accessNotConfigured")))
    const { error } = (await settle(getGoogleDriveFile("token-1", ID))) as {
      error: Error
    }
    expect(error.message).toBe(
      "The Google Drive request failed (403 accessNotConfigured)",
    )
  })

  it.each([
    [429, "rateLimitExceeded"],
    [403, "userRateLimitExceeded"],
    [503, "backendError"],
  ])("sends the request again after %i %s", async (status, reason) => {
    let requests = 0
    server.use(
      http.get(FILE_URL, () => {
        requests += 1
        return requests < 3 ? failure(status, reason) : HttpResponse.json(file)
      }),
    )
    expect(await settle(getGoogleDriveFile("token-1", ID))).toMatchObject({
      value: { id: ID },
    })
    expect(requests).toBe(3)
  })

  it("stops after five more tries, and after one for a person who waits", async () => {
    let requests = 0
    server.use(
      http.get(FILE_URL, () => {
        requests += 1
        return failure(429, "rateLimitExceeded")
      }),
    )
    expect(await settle(getGoogleDriveFile("token-1", ID))).toMatchObject({
      error: { message: expect.stringContaining("429") },
    })
    expect(requests).toBe(6)
    requests = 0
    await settle(getGoogleDriveFile("token-1", ID, { interactive: true }))
    expect(requests).toBe(2)
  })

  it("reports a refused token at once", async () => {
    server.use(
      http.get("https://www.googleapis.com/drive/v3/about", () =>
        failure(401, "authError"),
      ),
    )
    await expect(getGoogleDriveAccount("token-1")).rejects.toBeInstanceOf(
      GoogleDriveUnauthorizedError,
    )
  })

  it("exports each type in its format", async () => {
    server.use(
      http.get(EXPORT_URL, ({ request }) =>
        HttpResponse.text(
          new URL(request.url).searchParams.get("mimeType") ?? "",
        ),
      ),
    )
    const formatOf = (mimeType: (typeof file)["mimeType"]) =>
      exportGoogleDriveFile("token-1", { id: ID, mimeType })
    expect(await formatOf(GOOGLE_DRIVE_MIME_TYPES.document)).toBe(
      "text/markdown",
    )
    expect(
      await exportGoogleDriveFile("token-1", {
        id: ID,
        mimeType: GOOGLE_DRIVE_MIME_TYPES.presentation,
      }),
    ).toBe("text/plain")
    expect(
      await exportGoogleDriveFile("token-1", {
        id: ID,
        mimeType: GOOGLE_DRIVE_MIME_TYPES.spreadsheet,
      }),
    ).toBe("text/csv")
  })

  it("takes a document as plain text when its Markdown is too large", async () => {
    server.use(
      http.get(EXPORT_URL, ({ request }) =>
        request.url.includes("markdown")
          ? failure(403, "exportSizeLimitExceeded")
          : HttpResponse.text("The plain text"),
      ),
    )
    expect(await exportGoogleDriveFile("token-1", file)).toBe("The plain text")
  })

  it("gives null when each format is too large", async () => {
    server.use(
      http.get(EXPORT_URL, () => failure(403, "exportSizeLimitExceeded")),
    )
    expect(await exportGoogleDriveFile("token-1", file)).toBeNull()
  })
})

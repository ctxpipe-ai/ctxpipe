import { delay, HttpResponse, http } from "msw"
import { expect, fn, userEvent, waitFor, within } from "storybook/test"

import { signedInHandlers } from "@/mocks/handlers"
import {
  SHAREPOINT_STORY_APPLICATION_ID,
  SHAREPOINT_STORY_FOLDERS,
  SHAREPOINT_STORY_SITE,
  sharePointFoldersHandler,
  sharePointPath,
  sharePointSiteHandler,
} from "@/mocks/sharepoint-handlers"

import type { StoryRouteParams } from "../../../../.storybook/decorators/with-story-route"
import preview from "../../../../.storybook/preview"
import { sourceDialogStoryFrame } from "../source-dialog-story-frame"
import { SharePointScopeEditor } from "./sharepoint"

const [documents, policies] = SHAREPOINT_STORY_SITE.libraries
/** The site had this name when it was added, so its folder has it. */
const savedSite = {
  id: SHAREPOINT_STORY_SITE.id,
  name: "Handbook",
  pages: true,
  libraries: [{ ...documents }],
}
const savedScope = { sites: [savedSite] }

const meta = preview.meta({
  title: "Components/WorkspaceSources/SharePointScopeEditor",
  component: SharePointScopeEditor,
  decorators: [sourceDialogStoryFrame],
  beforeEach: ({ msw }) => {
    msw.use(
      ...signedInHandlers,
      sharePointSiteHandler(),
      sharePointFoldersHandler(),
    )
  },
  parameters: {
    app: "root",
    review: { kind: "component" },
    layout: "fullscreen",
    storyRoute: {
      pattern: "orgIndex",
      orgSlug: "acme",
    } satisfies StoryRouteParams,
  },
  args: {
    orgSlug: "acme",
    provider: "sharepoint",
    connectionId: "con_sharepoint1",
    initialScope: {},
    onChange: fn(),
  },
})

async function addSite(canvas: ReturnType<typeof within>, address: string) {
  await userEvent.type(
    await canvas.findByRole("textbox", { name: "Site address" }),
    address,
  )
  await userEvent.click(canvas.getByRole("button", { name: "Add site" }))
}

/**
 * SharePoint scope editor, where the user chooses the sites of a Workspace
 * source: the user added one site by its address, and its pages and all its
 * document libraries are selected.
 */
export const AddSite = meta.story({
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await addSite(canvas, "https://acme.sharepoint.com/sites/handbook")
    await canvas.findByRole("button", { name: /Folder of Policies/ })
    await expect(args.onChange).toHaveBeenLastCalledWith({
      sites: [{ ...SHAREPOINT_STORY_SITE, pages: true }],
    })
    await expect(
      canvas.getByRole("textbox", { name: "Site address" }),
    ).toHaveValue("")
  },
})

/**
 * SharePoint scope editor for a saved source, where the user cleared the pages
 * of the site and limited one document library to one of its folders.
 */
export const SelectFolder = meta.story({
  args: { initialScope: savedScope },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await userEvent.click(
      await canvas.findByRole("checkbox", { name: "Pages of Handbook" }),
    )
    await canvas.findByRole("checkbox", { name: "Policies of Handbook" })
    const folder = await canvas.findByRole("button", {
      name: /Folder of Documents/,
    })
    await waitFor(() => expect(folder).toBeEnabled())
    await userEvent.click(folder)
    await userEvent.click(await canvas.findByRole("option", { name: "Specs" }))
    // The saved names stay: a new one would move the files.
    await waitFor(() =>
      expect(args.onChange).toHaveBeenLastCalledWith({
        sites: [
          {
            ...savedSite,
            pages: false,
            libraries: [{ ...documents, folder: SHAREPOINT_STORY_FOLDERS[0] }],
          },
        ],
      }),
    )
  },
})

/**
 * SharePoint scope editor of a saved source when the folders of its document
 * library do not load: it says that all folders are selected, and the user can
 * try again.
 */
export const FoldersNotLoaded = meta.story({
  args: { initialScope: savedScope },
  beforeEach: ({ msw }) => {
    msw.use(
      http.get(
        sharePointPath("/folders"),
        () =>
          HttpResponse.json(
            { error: "SharePoint did not answer. Try again." },
            { status: 400 },
          ),
        { once: true },
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText(/All folders are selected/)).toBeVisible(),
    )
    await expect(
      canvas.getByRole("button", {
        name: "Load the folders of Documents again",
      }),
    ).toBeEnabled()
  },
})

/**
 * SharePoint scope editor after the user added a site that nobody granted to
 * ctxpipe: a warning tells what a SharePoint administrator must do, and gives
 * the application ID to copy.
 */
export const SiteNotGranted = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(sharePointSiteHandler(null))
  },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await addSite(canvas, "https://acme.sharepoint.com/sites/finance")
    await waitFor(() =>
      expect(canvas.getByText(SHAREPOINT_STORY_APPLICATION_ID)).toBeVisible(),
    )
    await expect(args.onChange).not.toHaveBeenCalled()
  },
})

/**
 * SharePoint scope editor after the user pasted an address that is not a
 * SharePoint site: an error shows the form of a good address.
 */
export const WrongAddress = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      http.get(sharePointPath("/site"), () =>
        HttpResponse.json(
          {
            error:
              "Paste the address of a SharePoint site, for example https://acme.sharepoint.com/sites/handbook. ctxpipe does not read personal OneDrive folders.",
          },
          { status: 400 },
        ),
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await addSite(canvas, "acme handbook")
    await waitFor(() =>
      expect(
        canvas.getByText(/Paste the address of a SharePoint site/),
      ).toBeVisible(),
    )
  },
})

/**
 * SharePoint scope editor after the user cleared the pages and the only
 * library of a site: an error tells the user to select something or to remove
 * the site, and the source cannot be saved.
 */
export const NoContentSelected = meta.story({
  args: { initialScope: savedScope },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await canvas.findByRole("checkbox", {
      name: `${policies?.name} of Handbook`,
    })
    await userEvent.click(
      canvas.getByRole("checkbox", { name: "Pages of Handbook" }),
    )
    await userEvent.click(
      canvas.getByRole("checkbox", { name: "Documents of Handbook" }),
    )
    await waitFor(() =>
      expect(
        canvas.getByText(/Select the pages or a document library/),
      ).toBeVisible(),
    )
    await expect(args.onChange).toHaveBeenLastCalledWith(null)
    // The user can also remove the site.
    await expect(
      canvas.getByRole("button", { name: "Remove Handbook" }),
    ).toBeVisible()
  },
})

/**
 * SharePoint scope editor of a saved source, right after the user opened it:
 * the document libraries of the site still load.
 */
export const Loading = meta.story({
  args: { initialScope: { sites: [{ ...savedSite, libraries: [] }] } },
  beforeEach: ({ msw }) => {
    msw.use(
      http.get(sharePointPath("/site"), async () => {
        await delay("infinite")
        return HttpResponse.json({})
      }),
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await expect(
      await canvas.findByText("Loading the libraries of Handbook"),
    ).toBeInTheDocument()
  },
})

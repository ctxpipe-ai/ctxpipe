import { delay, HttpResponse, http } from "msw"
import { expect, fn, userEvent, waitFor, within } from "storybook/test"

import { Modal } from "@/components/ui/Modal"
import {
  GOOGLE_DRIVE_STORY_FILES,
  GOOGLE_DRIVE_STORY_PICK,
  googleDriveFilesHandler,
  googleDrivePath,
  googlePickerHandlers,
} from "@/mocks/google-drive-handlers"
import { signedInHandlers } from "@/mocks/handlers"

import type { StoryRouteParams } from "../../../../.storybook/decorators/with-story-route"
import preview from "../../../../.storybook/preview"
import { sourceDialogStoryFrame } from "../source-dialog-story-frame"
import { GoogleDriveScopeEditor } from "./google-drive"

const launchPlan = {
  id: GOOGLE_DRIVE_STORY_FILES[0]?.id ?? "",
  title: "Launch plan (2026)",
}

const meta = preview.meta({
  title: "Components/WorkspaceSources/GoogleDriveScopeEditor",
  component: GoogleDriveScopeEditor,
  decorators: [sourceDialogStoryFrame],
  beforeEach: ({ msw }) => {
    msw.use(...signedInHandlers, googleDriveFilesHandler())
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
    provider: "google-drive",
    connectionId: "con_drive1",
    initialScope: {},
    onChange: fn(),
  },
})

/**
 * Google Drive scope editor, where the user chooses the files of a Workspace
 * source: one file was selected before, and the user ticked a second one from
 * the files that were picked for the connection.
 */
export const SelectPickedFiles = meta.story({
  args: { initialScope: { files: [launchPlan] } },
  play: async ({ args, canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await userEvent.click(
      await canvas.findByRole("checkbox", { name: "Roadmap 2027" }),
    )
    // A selected file keeps its title: a new one would move its folder.
    await expect(args.onChange).toHaveBeenLastCalledWith({
      files: [
        launchPlan,
        { id: GOOGLE_DRIVE_STORY_FILES[1]?.id, title: "Roadmap 2027" },
      ],
    })
  },
})

const added: unknown[] = []

/**
 * Google Drive scope editor in the Add source dialog, after the user picked a
 * file in the Google Picker: the new file is in the list and selected, and a
 * warning tells why another file was not added.
 */
export const PickInGoogleDrive = meta.story({
  decorators: [
    (Story) => (
      <Modal isOpen isDismissable>
        <div className="p-6">
          <Story />
        </div>
      </Modal>
    ),
  ],
  beforeEach: ({ msw }) => {
    added.length = 0
    msw.use(
      googleDriveFilesHandler({ files: [] }),
      ...googlePickerHandlers,
      http.post(googleDrivePath("/files"), async ({ request }) => {
        added.push(await request.json())
        return HttpResponse.json({
          canPick: true,
          files: [GOOGLE_DRIVE_STORY_PICK],
          refused: ["its owner does not allow downloads"],
        })
      }),
    )
  },
  play: async ({ args, canvasElement }) => {
    const body = within(canvasElement.ownerDocument.body)
    const openPicker = async () => {
      await userEvent.click(
        await body.findByRole("button", { name: "Pick files in Google Drive" }),
      )
      // By role: the open dialog does not hide the Picker.
      return within(await body.findByRole("dialog", { name: "Google Picker" }))
    }
    await userEvent.click(
      (await openPicker()).getByRole("button", { name: "Cancel the Picker" }),
    )
    await waitFor(() =>
      expect(body.queryByRole("dialog", { name: "Google Picker" })).toBeNull(),
    )
    await expect(added).toEqual([])
    // The press in the Picker did not close our dialog.
    await userEvent.click(
      (await openPicker()).getByRole("button", { name: "Select a file" }),
    )
    await waitFor(() =>
      expect(
        body.getByRole("checkbox", { name: "On-call handover notes" }),
      ).toBeChecked(),
    )
    await expect(added).toEqual([{ fileIds: [GOOGLE_DRIVE_STORY_PICK.id] }])
    await expect(args.onChange).toHaveBeenLastCalledWith({
      files: [
        {
          id: GOOGLE_DRIVE_STORY_PICK.id,
          title: GOOGLE_DRIVE_STORY_PICK.name,
        },
      ],
    })
    await expect(
      body.getByText(/its owner does not allow downloads/),
    ).toBeVisible()
  },
})

/**
 * Google Drive scope editor right after the user connected a Google account:
 * no file is picked, so the list tells where the picked files will show.
 */
export const NoFilesPicked = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(googleDriveFilesHandler({ files: [] }))
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(canvas.getByText("No files are picked yet")).toBeVisible(),
    )
  },
})

/**
 * Google Drive scope editor for an admin who did not connect the Google
 * account: the admin can select the picked files, and reads who can pick more.
 */
export const AnotherAdmin = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(googleDriveFilesHandler({ canPick: false }))
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await waitFor(() =>
      expect(
        canvas.getByText(/Only the person who connected this Google account/),
      ).toBeVisible(),
    )
    await expect(
      canvas.queryByRole("button", { name: "Pick files in Google Drive" }),
    ).toBeNull()
  },
})

/**
 * Google Drive scope editor right after the user pressed Pick files: Google
 * does not accept the access any more, so an error asks for a reconnect.
 */
export const PickerRefused = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      http.post(googleDrivePath("/picker-token"), () =>
        HttpResponse.json(
          {
            error:
              "Google does not accept the access of this connection. Reconnect Google Drive.",
          },
          { status: 400 },
        ),
      ),
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await userEvent.click(
      await canvas.findByRole("button", { name: "Pick files in Google Drive" }),
    )
    await waitFor(() =>
      expect(canvas.getByText(/Reconnect Google Drive/)).toBeVisible(),
    )
  },
})

/**
 * Google Drive scope editor, where the user chooses the files of a Workspace
 * source: the list of the picked files still loads.
 */
export const Loading = meta.story({
  beforeEach: ({ msw }) => {
    msw.use(
      http.get(googleDrivePath("/files"), async () => {
        await delay("infinite")
        return HttpResponse.json({})
      }),
    )
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body)
    await expect(
      await canvas.findByText("Loading the picked files"),
    ).toBeInTheDocument()
  },
})

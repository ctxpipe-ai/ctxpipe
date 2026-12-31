import {
  useIsMutating,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query"
import { useState } from "react"
import { toast } from "sonner"

import type { ConversationDetail } from "@/features/chat/types"

import {
  conversationCommitPushEnabled,
  conversationPublishErrorMessage,
  conversationPullRequestAction,
} from "./conversationPublish"
import {
  conversationGitStatusOptions,
  conversationPullRequestOptions,
  createConversationPullRequest,
  pushConversationBranch,
  workspaceKeys,
} from "./queries"
import type {
  ConversationGitStatusResponse,
  ConversationPullRequestResponse,
} from "./types"
import type { ConversationCtaChrome } from "./WorkspaceChatChrome"

export function conversationPushMutationKey(
  orgSlug: string,
  conversationId: string,
) {
  return ["conversation-push", orgSlug, conversationId] as const
}

export function conversationCreatePrMutationKey(
  orgSlug: string,
  conversationId: string,
) {
  return ["conversation-create-pr", orgSlug, conversationId] as const
}

export function useConversationPublish(input: {
  orgSlug: string
  conversationId: string
  workspaceId: string
  title: string
  statusEnabled: boolean
  /** The conversation has a pull request, so its state is read. */
  pullEnabled: boolean
  /** The session branch, known without a running sandbox. */
  lastBranch?: string | null
  /** The session branch is on GitHub (known without a running sandbox). */
  published?: boolean
}) {
  const {
    orgSlug,
    conversationId,
    workspaceId,
    title,
    statusEnabled,
    pullEnabled,
  } = input
  const queryClient = useQueryClient()
  const statusQuery = useQuery({
    ...conversationGitStatusOptions(orgSlug, conversationId),
    enabled: statusEnabled,
  })
  const pullQuery = useQuery(
    conversationPullRequestOptions(orgSlug, conversationId, pullEnabled),
  )
  const status = statusQuery.data ?? null
  const branch = status?.branch ?? input.lastBranch
  // The branch that the server refused as merged. The page can learn of the
  // merge from this refusal only, so it stays after the error goes.
  const [mergedBranch, setMergedBranch] = useState<string | null>(null)
  const pushKey = conversationPushMutationKey(orgSlug, conversationId)
  const createPrKey = conversationCreatePrMutationKey(orgSlug, conversationId)

  const pushMutation = useMutation({
    mutationKey: pushKey,
    mutationFn: () => pushConversationBranch(orgSlug, conversationId),
    onError: (error) => {
      toast.error(conversationPublishErrorMessage("Sync", error))
    },
    onSuccess: (result) => {
      queryClient.setQueryData<ConversationDetail>(
        workspaceKeys.conversation(orgSlug, conversationId, workspaceId),
        (old) =>
          old
            ? {
                ...old,
                conversation: {
                  ...old.conversation,
                  lastBranch: result.branch,
                  branchTreeUrl: result.treeUrl,
                },
              }
            : old,
      )
      queryClient.setQueryData<ConversationGitStatusResponse>(
        workspaceKeys.conversationGitStatus(orgSlug, conversationId),
        (old) =>
          old
            ? { ...old, unpushed: false, published: true, dirty: false }
            : old,
      )
      // The thread shows the stored Sync entry.
      void queryClient.invalidateQueries({
        queryKey: workspaceKeys.conversationTurnChanges(
          orgSlug,
          conversationId,
        ),
      })
    },
  })
  const createPrMutation = useMutation({
    mutationKey: createPrKey,
    mutationFn: () =>
      createConversationPullRequest(orgSlug, conversationId, { title }),
    onError: (error) => {
      toast.error(conversationPublishErrorMessage("Create PR", error))
      if (error.message === "pr_merged") setMergedBranch(branch ?? null)
    },
    onSuccess: (result) => {
      queryClient.setQueryData<ConversationDetail>(
        workspaceKeys.conversation(orgSlug, conversationId, workspaceId),
        (old) =>
          old
            ? {
                ...old,
                conversation: {
                  ...old.conversation,
                  lastBranch: result.branch,
                  lastChatPrNumber: result.prNumber,
                },
              }
            : old,
      )
      queryClient.setQueryData<ConversationPullRequestResponse>(
        workspaceKeys.conversationPullRequest(orgSlug, conversationId),
        result,
      )
    },
    // The push can succeed also when the pull request fails to open.
    onSettled: () => {
      void queryClient.invalidateQueries({
        queryKey: workspaceKeys.conversationTurnChanges(
          orgSlug,
          conversationId,
        ),
      })
    },
  })

  const pushPending = useIsMutating({ mutationKey: pushKey }) > 0
  const createPrPending = useIsMutating({ mutationKey: createPrKey }) > 0
  const pull = pullEnabled ? pullQuery.data : null
  const publishError = pushMutation.error
    ? conversationPublishErrorMessage("Sync", pushMutation.error)
    : createPrMutation.error
      ? conversationPublishErrorMessage("Create PR", createPrMutation.error)
      : null
  const branchAction =
    mergedBranch && mergedBranch === branch
      ? null
      : conversationPullRequestAction({
          status,
          pull,
          published: input.published,
        })
  const commitEnabled = conversationCommitPushEnabled(status)

  /**
   * A new try or a new message can fix the cause, so the old error must not
   * stay. A step that still runs keeps its state, so its error can show.
   */
  const clearError = () => {
    if (pushMutation.isError) pushMutation.reset()
    if (createPrMutation.isError) createPrMutation.reset()
  }

  const chrome: ConversationCtaChrome = {
    commitPush: {
      visible: commitEnabled || pushPending,
      enabled: commitEnabled,
      pending: pushPending,
      onPress: () => {
        clearError()
        pushMutation.mutate()
      },
    },
    pullRequest: {
      action: createPrPending ? "create" : branchAction,
      pending: createPrPending,
      href: pull?.pullUrl,
      onPress: () => {
        clearError()
        createPrMutation.mutate()
      },
    },
    error: publishError,
  }

  return { status, chrome, clearError }
}

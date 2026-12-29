import {
  useIsMutating,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query"
import { toast } from "sonner"

import type { ConversationDetail } from "@/features/chat/types"

import {
  conversationCommitPushEnabled,
  conversationPublishErrorMessage,
  conversationPullRequestAction,
  conversationPullRequestVisible,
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
  pullEnabled: boolean
  fallbackPrState?: string | null
  fallbackPullUrl?: string | null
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
                  lastChatPrUrl: result.pullUrl,
                  prState: result.prState,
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
  const status = statusQuery.data ?? null
  // A merged branch gets no second pull request: the next message continues on
  // a new branch.
  const pull = pullQuery.data
  const branchMerged =
    pull?.prState === "merged" &&
    (status?.branch ?? pull.branch) === pull.branch
  const publishError = pushMutation.error
    ? conversationPublishErrorMessage("Sync", pushMutation.error)
    : createPrMutation.error
      ? conversationPublishErrorMessage("Create PR", createPrMutation.error)
      : null
  const pullAction = conversationPullRequestAction(
    pull?.prState ?? input.fallbackPrState,
  )
  const commitEnabled = conversationCommitPushEnabled(status)

  const chrome: ConversationCtaChrome = {
    commitPush: {
      visible: commitEnabled || pushPending,
      enabled: commitEnabled,
      pending: pushPending,
      onPress: () => {
        createPrMutation.reset()
        pushMutation.mutate()
      },
    },
    pullRequest: {
      visible:
        (!branchMerged &&
          (conversationPullRequestVisible(status, pullAction) ||
            // Without a running sandbox the pushed branch is still publishable.
            (!status && Boolean(input.published)))) ||
        createPrPending,
      action: pullAction,
      pending: createPrPending,
      href: pull?.pullUrl ?? input.fallbackPullUrl ?? null,
      onPress: () => {
        pushMutation.reset()
        createPrMutation.mutate()
      },
    },
    error: publishError,
  }

  /** A new message can fix the cause, so the old error must not stay. */
  const clearError = () => {
    pushMutation.reset()
    createPrMutation.reset()
  }

  return { status, chrome, clearError }
}

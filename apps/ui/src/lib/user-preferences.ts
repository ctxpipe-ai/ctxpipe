import { useSyncExternalStore } from "react"

const USER_PREFERENCES_KEY = "ctxpipe:userPreferences"

export const SIDE_NAV_COLLAPSED_WIDTH = 44
export const SIDE_NAV_DEFAULT_WIDTH = 224
export const SIDE_NAV_MIN_WIDTH = 180
export const SIDE_NAV_MAX_WIDTH = 360

/** Setup guide and hint state of one user in one organization (CTX-552). */
export type OrgGuidePreferences = {
  collapsed?: boolean
  dismissedAt?: string
  completedAt?: string
  exploredAt?: string
  hintsSeen?: string[]
}

type UserPreferences = {
  selectedOrganizationSlug: string | null
  isSideNavExpanded: boolean | null
  sideNavWidth: number
  /** Keyed by `${userId}:${orgSlug}`. */
  orgGuides: Record<string, OrgGuidePreferences>
  /**
   * The Home notices that the user dismissed: upgrade toasts (CTX-894), by
   * {@link upgradeDismissKey}, and hydrate problem toasts (CTX-915). A changed
   * notice has a new key, so it shows again. The name stays for stored data.
   */
  dismissedUpgrades: string[]
  /**
   * Per chat, the end time (epoch ms, from the server) of the newest turn
   * that the user has seen. A chat whose newest finished turn ended later is
   * unread (CTX-941).
   */
  seenConversations: Record<string, number>
  /**
   * The date (YYYY-MM-DD) of the newest changelog entry that this browser
   * opened from the "What's new" link (CTX-2018).
   */
  seenChangelogEntry: string | null
}

/** The most chats whose last-seen time the browser keeps. */
const SEEN_CONVERSATIONS_MAX = 200

/** Record that the user saw the chat up to `at`; the oldest entries drop out. */
export function withSeenConversation(
  preferences: UserPreferences,
  conversationId: string,
  at: number,
): UserPreferences {
  if (preferences.seenConversations[conversationId] === at) return preferences
  const { [conversationId]: _previous, ...rest } = preferences.seenConversations
  return {
    ...preferences,
    seenConversations: Object.fromEntries(
      Object.entries({ ...rest, [conversationId]: at }).slice(
        -SEEN_CONVERSATIONS_MAX,
      ),
    ),
  }
}

/** The most dismissed upgrade keys that the browser keeps. */
const DISMISSED_UPGRADES_MAX = 100

/** The key of one state of one upgrade item. */
export function upgradeDismissKey(item: {
  orgSlug: string
  workspaceSlug: string
  key: string
  status: string
}): string {
  return [item.orgSlug, item.workspaceSlug, item.key, item.status].join("/")
}

/** Show again the dismissed upgrades in `keys`. */
export function withoutDismissedUpgrades(
  preferences: UserPreferences,
  keys: readonly string[],
): UserPreferences {
  return {
    ...preferences,
    dismissedUpgrades: preferences.dismissedUpgrades.filter(
      (key) => !keys.includes(key),
    ),
  }
}

/** Add `key` to the dismissed upgrades; the oldest keys drop out. */
export function withDismissedUpgrade(
  preferences: UserPreferences,
  key: string,
): UserPreferences {
  if (preferences.dismissedUpgrades.includes(key)) return preferences
  return {
    ...preferences,
    dismissedUpgrades: [...preferences.dismissedUpgrades, key].slice(
      -DISMISSED_UPGRADES_MAX,
    ),
  }
}

export function clampSideNavWidth(width: number): number {
  return Math.min(
    SIDE_NAV_MAX_WIDTH,
    Math.max(SIDE_NAV_MIN_WIDTH, Math.round(width)),
  )
}

function defaultPreferences(): UserPreferences {
  return {
    selectedOrganizationSlug: null,
    isSideNavExpanded: true,
    sideNavWidth: SIDE_NAV_DEFAULT_WIDTH,
    orgGuides: {},
    dismissedUpgrades: [],
    seenConversations: {},
    seenChangelogEntry: null,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseDate(value: unknown): string | undefined {
  return typeof value === "string" && !Number.isNaN(Date.parse(value))
    ? value
    : undefined
}

/** Keep only the known fields with the correct type; drop the rest. */
function parseOrgGuide(value: unknown): OrgGuidePreferences | null {
  if (!isRecord(value)) return null
  const guide: OrgGuidePreferences = {}
  if (typeof value.collapsed === "boolean") guide.collapsed = value.collapsed
  const dismissedAt = parseDate(value.dismissedAt)
  if (dismissedAt) guide.dismissedAt = dismissedAt
  const completedAt = parseDate(value.completedAt)
  if (completedAt) guide.completedAt = completedAt
  const exploredAt = parseDate(value.exploredAt)
  if (exploredAt) guide.exploredAt = exploredAt
  if (Array.isArray(value.hintsSeen)) {
    guide.hintsSeen = value.hintsSeen.filter(
      (id): id is string => typeof id === "string",
    )
  }
  return guide
}

/** Parse the stored value. A missing or malformed value gives the defaults. */
export function parseUserPreferences(raw: string | null): UserPreferences {
  if (!raw) return defaultPreferences()
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return defaultPreferences()
  }
  if (!isRecord(parsed)) return defaultPreferences()
  const orgGuides: Record<string, OrgGuidePreferences> = {}
  if (isRecord(parsed.orgGuides)) {
    for (const [key, value] of Object.entries(parsed.orgGuides)) {
      const guide = parseOrgGuide(value)
      if (guide) orgGuides[key] = guide
    }
  }
  const seenConversations: Record<string, number> = {}
  if (isRecord(parsed.seenConversations)) {
    for (const [id, at] of Object.entries(parsed.seenConversations)) {
      if (typeof at === "number" && Number.isFinite(at)) {
        seenConversations[id] = at
      }
    }
  }
  return {
    selectedOrganizationSlug:
      typeof parsed.selectedOrganizationSlug === "string"
        ? parsed.selectedOrganizationSlug
        : null,
    isSideNavExpanded:
      typeof parsed.isSideNavExpanded === "boolean"
        ? parsed.isSideNavExpanded
        : true,
    sideNavWidth:
      typeof parsed.sideNavWidth === "number"
        ? clampSideNavWidth(parsed.sideNavWidth)
        : SIDE_NAV_DEFAULT_WIDTH,
    orgGuides,
    dismissedUpgrades: Array.isArray(parsed.dismissedUpgrades)
      ? parsed.dismissedUpgrades
          .filter((key): key is string => typeof key === "string")
          .slice(-DISMISSED_UPGRADES_MAX)
      : [],
    seenConversations: Object.fromEntries(
      Object.entries(seenConversations).slice(-SEEN_CONVERSATIONS_MAX),
    ),
    seenChangelogEntry:
      typeof parsed.seenChangelogEntry === "string"
        ? parsed.seenChangelogEntry
        : null,
  }
}

const SERVER_PREFERENCES = defaultPreferences()
const listeners = new Set<() => void>()
/** The last stored text and its parse, so a snapshot keeps its identity. */
let cache: { raw: string | null; value: UserPreferences } | null = null

function readRaw(): string | null {
  try {
    return window.localStorage.getItem(USER_PREFERENCES_KEY)
  } catch {
    return cache?.raw ?? null
  }
}

/** Reads storage each time, so a change from elsewhere (a test) shows too. */
function snapshot(): UserPreferences {
  const raw = readRaw()
  if (!cache || cache.raw !== raw) {
    cache = { raw, value: parseUserPreferences(raw) }
  }
  return cache.value
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function updatePreferences(
  updater: (prev: UserPreferences) => UserPreferences,
) {
  const next = updater(snapshot())
  const raw = JSON.stringify(next)
  try {
    window.localStorage.setItem(USER_PREFERENCES_KEY, raw)
  } catch {
    // Storage can be full or blocked. Keep the value for this page.
  }
  cache = { raw, value: next }
  for (const listener of listeners) listener()
}

/**
 * One store for every hook, so all readers see an update at once. The
 * server render and hydration use the defaults; `isLoaded` is false then.
 */
export function useUserPreferences() {
  const preferences = useSyncExternalStore(
    subscribe,
    snapshot,
    () => SERVER_PREFERENCES,
  )
  const isLoaded = useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  )
  return [preferences, updatePreferences, isLoaded] as const
}

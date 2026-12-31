import type { ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { beforeEach, describe, expect, it, vi } from "vitest"

const useRouterMock = vi.fn()
const useGetAuthConfigMock = vi.fn()
const useAuthEvlogIdentityMock = vi.fn()
const authQueryProviderMock = vi.fn()
const authUiProviderTanstackMock = vi.fn()

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children?: ReactNode }) => children,
  useRouter: useRouterMock,
}))

vi.mock("@/lib/useGetAuthConfig", () => ({
  useGetAuthConfig: useGetAuthConfigMock,
}))

vi.mock("@/lib/useAuthEvlogIdentity", () => ({
  useAuthEvlogIdentity: useAuthEvlogIdentityMock,
}))

vi.mock("@daveyplate/better-auth-tanstack", () => ({
  AuthQueryProvider: ({ children }: { children?: ReactNode }) => {
    authQueryProviderMock()
    return children
  },
}))

vi.mock("@daveyplate/better-auth-ui/tanstack", () => ({
  AuthUIProviderTanstack: ({
    children,
    ...props
  }: {
    children?: ReactNode
    [key: string]: unknown
  }) => {
    authUiProviderTanstackMock(props)
    return children
  },
}))

describe("AuthProvider", () => {
  beforeEach(() => {
    useRouterMock.mockReset()
    useGetAuthConfigMock.mockReset()
    useAuthEvlogIdentityMock.mockReset()
    authQueryProviderMock.mockReset()
    authUiProviderTanstackMock.mockReset()

    useRouterMock.mockReturnValue({
      state: { location: { pathname: "/.auth/account/security" } },
      invalidate: vi.fn(),
    })
    useGetAuthConfigMock.mockReturnValue({ data: { providers: [] } })
  })

  it("enables personal API key UI but disables organization API keys in provider config", async () => {
    // User settings = personal keys only. better-auth-ui's CreateApiKeyDialog
    // gates its organization/personal selector on contextOrganization.apiKey;
    // leaving it true would let users mint org keys from /.auth/account/api-keys.
    // Org key minting lives in features/organization/OrganizationApiKeysCard.
    const { AuthProvider } = await import("./AuthProvider")

    renderToStaticMarkup(
      <AuthProvider>
        <div>content</div>
      </AuthProvider>,
    )

    expect(useAuthEvlogIdentityMock).toHaveBeenCalledTimes(1)
    expect(authQueryProviderMock).toHaveBeenCalledTimes(1)
    expect(authUiProviderTanstackMock).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: true,
        basePath: "/.auth",
        account: { basePath: "/.auth/account" },
        organization: {
          basePath: "/.auth/organization",
          apiKey: false,
        },
      }),
    )
  })

  it("enables organization API-key navigation only inside organization settings", async () => {
    useRouterMock.mockReturnValue({
      state: { location: { pathname: "/acme/organization/members" } },
      invalidate: vi.fn(),
    })
    const { AuthProvider } = await import("./AuthProvider")

    renderToStaticMarkup(
      <AuthProvider>
        <div>content</div>
      </AuthProvider>,
    )

    expect(authUiProviderTanstackMock).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: true,
        organization: {
          slug: "acme",
          basePath: "/.auth/organization",
          apiKey: true,
        },
      }),
    )
  })

  it("keeps the organization key selector out of personal account routes", async () => {
    const { AuthProvider } = await import("./AuthProvider")
    const cases = [
      { pathname: "/.auth/account/security", apiKey: false },
      { pathname: "/.auth/account/api-keys", apiKey: false },
      { pathname: "/acme/organization/members", apiKey: true },
      { pathname: "/acme/organization/api-keys", apiKey: true },
    ]
    for (const { pathname } of cases) {
      useRouterMock.mockReturnValue({
        state: { location: { pathname } },
        invalidate: vi.fn(),
      })
      renderToStaticMarkup(
        <AuthProvider>
          <div>content</div>
        </AuthProvider>,
      )
    }
    for (const [
      index,
      call,
    ] of authUiProviderTanstackMock.mock.calls.entries()) {
      const props = call[0] as { organization?: { apiKey?: boolean } }
      expect(props.organization?.apiKey).toBe(cases[index]?.apiKey)
    }
  })

  it.each([
    ["the sign-up page", "/.auth/sign-up"],
    ["an invite link", "/invite/v1.payload.signature"],
  ])(
    "sends a finished sign-up from %s to the check-your-email page with its destination, and the address in the history state only",
    async (_, pathname) => {
      const location = { origin: "http://localhost", pathname, href: "" }
      vi.stubGlobal("window", { location })
      vi.stubGlobal("document", {
        querySelector: () => ({ value: "jordan.lee@example.com" }),
      })
      const routerNavigate = vi.fn()
      useRouterMock.mockReturnValue({
        state: { location: { pathname } },
        navigate: routerNavigate,
        invalidate: vi.fn(),
      })
      const { AuthProvider } = await import("./AuthProvider")

      renderToStaticMarkup(
        <AuthProvider>
          <div>content</div>
        </AuthProvider>,
      )
      const { navigate } = authUiProviderTanstackMock.mock.calls[0]?.[0] as {
        navigate: (href: string) => void
      }
      navigate("/.auth/sign-in?redirectTo=%2F.auth%2Fconsent")

      expect(routerNavigate).toHaveBeenCalledWith({
        href: "/.auth/email-verification?redirectTo=%2F.auth%2Fconsent",
        state: { verificationEmail: "jordan.lee@example.com" },
      })
      expect(location.href).toBe("")
      vi.unstubAllGlobals()
    },
  )

  it("asks for a new sign-in when a provider token cannot be read", async () => {
    const { toast } = await import("sonner")
    const info = vi.spyOn(toast, "info")
    const { AuthProvider } = await import("./AuthProvider")
    renderToStaticMarkup(
      <AuthProvider>
        <div>content</div>
      </AuthProvider>,
    )
    const props = authUiProviderTanstackMock.mock.lastCall?.[0] as {
      toast: (options: { variant: "error"; message: string }) => void
    }

    props.toast({
      variant: "error",
      message: "Failed to get a valid access token",
    })

    expect(info).toHaveBeenCalledWith(
      expect.stringContaining("Sign in with that provider again"),
      { id: "provider-token" },
    )
  })

  it("gives better-auth-ui the account list with Better Auth row ids", async () => {
    const { AuthProvider } = await import("./AuthProvider")
    const { useListAccountsWithRowIds } =
      await import("@/features/auth/provider-accounts")

    renderToStaticMarkup(
      <AuthProvider>
        <div>content</div>
      </AuthProvider>,
    )

    expect(authUiProviderTanstackMock).toHaveBeenCalledWith(
      expect.objectContaining({
        hooks: { useListAccounts: useListAccountsWithRowIds },
      }),
    )
  })
})

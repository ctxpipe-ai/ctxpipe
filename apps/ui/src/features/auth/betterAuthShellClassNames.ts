import type {
  AccountViewProps,
  AuthViewProps,
} from "@daveyplate/better-auth-ui"

/**
 * Shared @daveyplate/better-auth-ui shell styling for AccountView and OrganizationView:
 * house radius, teal active nav, ctx surfaces.
 */
export const betterAuthShellClassNames: NonNullable<
  AccountViewProps["classNames"]
> = {
  sidebar: {
    button:
      "rounded-md px-3 text-sm font-normal tracking-normal transition-colors hover:bg-white/[0.05]",
    buttonActive: "text-teal-400",
  },
  drawer: {
    menuItem: "rounded-md",
  },
  card: {
    // `related` from the header to the body, as in the house `Card`.
    base: "ctx-border ctx-surface gap-related rounded-md border-border shadow-none",
    header: "gap-pair",
    // The role of a card title (`type-heading`), so the page `h1` stays the
    // largest text. The library merges its own classes with plain
    // tailwind-merge, which does not know the roles, and its size, leading
    // and weight classes come after the roles in the CSS. Thus the title
    // also names the values of the role, so that the merge drops the
    // library classes.
    title: "type-heading text-base leading-6 font-medium md:text-base",
    description: "type-body text-sm md:text-sm",
    footer: "rounded-md border-border bg-transparent shadow-none",
    cell: "rounded-md border border-border bg-transparent shadow-none",
    input:
      "!rounded-md border-border bg-transparent shadow-none focus-visible:border-teal-400/50 focus-visible:ring-1 focus-visible:ring-teal-400/35",
    button: "!rounded-md",
    outlineButton: "!rounded-md",
    primaryButton: "!rounded-md",
    secondaryButton: "!rounded-md",
    destructiveButton: "!rounded-md",
    skeleton: "rounded-md",
    dialog: {
      content: "rounded-md border-border",
      header: "",
      footer: "rounded-md",
    },
  },
}

/**
 * Shared @daveyplate/better-auth-ui auth page styling for Sign In / Sign Up:
 * house radius for cards, fields and buttons.
 */
export const betterAuthEmailPlaceholder = "you@company.com"

export const betterAuthAuthViewClassNames: NonNullable<
  AuthViewProps["classNames"]
> = {
  // The 32 px padding of an onboarding surface, as on `AuthLogoCard`. The
  // library merges the class of the view before `base`, so `base` sets only
  // the bottom: the top is `authLogoCardPaddingTop` under the logo, else
  // `authCardPaddingTop`.
  base: "ctx-border ctx-surface rounded-md border-border pb-8 shadow-none",
  // The cap trim and the `pair` space of the house titles. The title keeps
  // the size of the library (it is the title of the page).
  header: "rounded-md gap-pair px-8",
  title: "trim-cap",
  description: "type-body text-sm md:text-sm",
  content: "rounded-md px-8",
  footer: "rounded-md border-border bg-transparent px-8 shadow-none",
  form: {
    input:
      "!rounded-md border-border bg-transparent shadow-none focus-visible:border-teal-400/50 focus-visible:ring-1 focus-visible:ring-teal-400/35",
    button: "!rounded-md",
    primaryButton: "!rounded-md",
    secondaryButton: "!rounded-md",
    outlineButton: "!rounded-md",
    providerButton: "!rounded-md",
  },
}

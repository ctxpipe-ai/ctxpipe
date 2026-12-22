---
name: product-ui
description: Product UI craft for apps/ui—translate intent to house patterns, hierarchy and layout, DESIGN.md identity. Use when building or restyling product screens, empty states, lists, forms, settings, or polish in apps/ui.
---

# Product UI (`apps/ui`)

Designer-quality Operate UI from intent. Identity lives in [`apps/ui/DESIGN.md`](../../../apps/ui/DESIGN.md). Implementation stays in the [react](../react/SKILL.md) and [storybook](../storybook/SKILL.md) skills. Radical / landing-page exploration stays in [prototype](../prototype/SKILL.md).

Do not install marketing `frontend-design` on this surface. Do not paste copyrighted book text or figures into a skill or the repo: write the tactic as a house rule in our own words. Do not invent a palette, typeface, or shell.

## 1. Read identity

Open [`apps/ui/DESIGN.md`](../../../apps/ui/DESIGN.md). Apply it on **new or touched** UI.

**Done when:** you can name the radius (`rounded-md`), primary (white/light), accent (teal), title scale (`text-lg` / `text-xl` on product screens), the brand signatures you will reuse (status dot + word, monospace for ids), the **House decisions** that apply, and the **Priority order** that settles a conflict between two rules.

## 2. Feature, not shell

Design the **feature content** first. Smallest useful version: the fields, rows, or CTA the user asked for. Empty / loading / error only for *this* feature. No implied attachments, extra tabs, or marketing chrome.

Leave `AppShell`, SideNav, and page-wide atmosphere alone unless the user asked to change them. Product chrome stays undecorated (no grid, no teal/blue glow).

When polishing a **named region** of existing chrome or a dense control list: change only that region — do not push experiments into shared class helpers that restyle siblings. After visual polish, **Tab** the surface once — focus rings, clipping, and non-outline affordances (resize line + arrows) are part of done. Use [`focus-styles.ts`](../../../apps/ui/src/lib/focus-styles.ts); see [DESIGN.md](../../../apps/ui/DESIGN.md) **Focus / keyboard**.

**Done when:** the planned surface is the feature; the shell is unchanged; every control has a backend or an explicit out-of-scope note.

## 3. Translate intent → pattern

User words are jobs, not HTML tags. For each chunk of UI, name:

1. **Job** — scan, compare, act, learn, or confirm? (Not “render a list.”)
2. **Shape of each item** — title only? title + supporting line? title + meta + action?
3. **Count and relationship** — 2–5 peers, a sequence, one protagonist + extras, or 20+ rows?
4. **Pattern** — pick from [references/information-design.md](references/information-design.md), or write one sentence justifying a new one.
5. **Primitive test** — if the markup is the HTML word the user said (`ul`, `table`, `form`, `p`) and nothing else, revise.

**Done when:** every user-facing collection, status, empty, error, and choice has a named pattern, and none is a bare HTML primitive unless the exception in that file applies (inline prose, legal/consent, true outline).

## 4. Hierarchy + layout pass

After the pattern, before code, name these against DESIGN.md **Hierarchy and grouping** (with its **Gestalt lens**) and **Alignment and spacing**:

- **Primary / secondary / tertiary** on this surface (one primary action)
- **How hierarchy is made**, and the strong signals that the screen spends
- **Groups** — the region that holds each group
- **Width** — `max-w-*` for forms/prose, or full-bleed data surface?

**Done when:** those four are written, there is one primary action, and the plan does not use `text-3xl` on a product title or stretch a form to the nav.

## 5. Observe a nearby screen

Open a shipped screen in the same feature (or the closest `components/ui` primitive). Steal unintuitive details: numbered step markers, hairline recipes, `.ctx-node` icon enclosure, pill + dot + word, catalog rows that are a `ul` used as layout.

For a new control or screen, also find how comparable tools show it. Name that reference pattern in the purpose of its story: the visual critic reads the purpose.

**Done when:** you can point at the anchor file, name two details you will copy, and name the reference pattern of each new control or screen.

## 6. Plan states

For this feature only: empty, loading, error, and dense data.

Empty, error and the edge states (long names, zero, one or many items): DESIGN.md **State and feedback**.

Loading: pick the **kind** first. Do not mix them.

| Kind | When | UI |
|------|------|-----|
| Region | Fetching a list, tree, thread, or pane whose shape we already ship | [`Skeleton`](../../../apps/ui/src/components/ui/Skeleton.tsx) / `SkeletonRow` that matches the populated rows. Not “Loading…” |
| Process | Long job or unknown structure (hydrate, OAuth wait, discovery) | [`InlineLoader`](../../../apps/ui/src/components/ui/InlineLoader.tsx) |
| Control | Mutation on a button | `Button isPending` |
| Status | Known entity, in-progress (health, indexing, streaming) | Pulse-dot **plus** the word. A static state has a still dot |

Each surface that fetches has a `Loading` (or `Checking` / `Hydrating`) story with `delay("infinite")`.

**Interaction responsiveness:** selected chrome (tabs, pane switchers, SideNav rows, org switcher) updates **on the click**; the skeleton stays inside the region that needs data. The **page body** stays too — sibling columns, `AppShell`, and in-page state must not remount while one region fetches. Home / Connectors / Workspace share the org `AppShell`; a client page click must not remount the nav or wait on a loader before the main column swaps. A click that leaves chrome or the rest of the page unchanged until the next route paints is not done. SSR still includes the landing region in the first HTML (see [react](../react/SKILL.md) **Feel fast**).

**Done when:** each state has a pattern; empty chrome is hidden; the empty CTA is `variant="primary"`; selected chrome moves on press; the region that needs data skeletons and everything else stays; first HTML still has the landing region; a region wait is a skeleton, not `"Loading…"` or a centered spinner.

## 7. Build

- Primitives from `src/components/ui/*` (React Aria). Do not invent a new Button or checkbox.
- **Find the component first.** In `apps/ui`, run `npx storybook tools docs list`, then `npx storybook tools docs show --id <id>` for each component that you can use. The description of a component tells what it is for and when to use it instead of a similar one. No dev server is necessary. A shared component with no story is not in `docs list`: read the JSDoc in its source in `src/components/ui/`. A new component needs a description (a CI check). See the [storybook](../storybook/SKILL.md) skill, "Component docs".
- **React Aria first:** tabs, dialogs, menus, lists, links, and similar controls start from [React Aria Components](https://react-spectrum.adobe.com/react-aria/components.html). Use the house wrapper in `src/components/ui/*` when the visual matches; otherwise compose RAC primitives (`Tabs` / `TabList` / `Tab`, `Button`, `Link`, …) and style them. Hand-rolled `<button>` tablists are not a substitute for `Tabs`.
- Radius, type, color, space, icons and named Tailwind utilities: DESIGN.md **Personality** and **Tokens we keep**.
- **Feel fast:** interaction responsiveness is UX. Selected chrome (nav, tabs, panes, switchers) must move on the click — set it in the handler, do not wait for `useSearch()` / `useMatchRoute` / `loaderDeps`. Do not remount the shell or sibling panes for in-page identity. Client loaders do not `await` in-page detail. Route loaders warm **enter** (SSR still includes the landing region). Local `Suspense` for the region that is loading. See [react](../react/SKILL.md) **Feel fast**.
- **Responsive — CSS-first:** Express breakpoints with Tailwind (`sm:`, `md:`, `lg:`, `max-md:`, …) — visibility, padding, borders, column layout, overlay vs rail. Reach for JS (`matchMedia`, `useMediaQuery`, resize Effects) **only when CSS cannot do the job** (interactive state like an open drawer; a one-shot `matchMedia` inside a click handler is fine). Do not drive layout chrome from reactive media-query state when a responsive class would suffice.

Then follow the [react](../react/SKILL.md) skill for data flow.

**Done when:** the markup matches the named pattern, uses existing primitives and the house tokens, responsive behaviour is CSS-first, and selected chrome moves on the click.

## 8. Scan

Run all three. Fix before considering the UI done.

**Noun test** — did I implement the HTML word or the job? Feature/capability copy is icon + title + one-line rows, not `list-disc`.

**Rules** — apply each section of DESIGN.md **Rules, in priority order** to this output, from the top. **Polish** is the tell-scan. When two rules conflict, the higher section wins.

**Craft** — apply every yes/no in [references/visual-craft.md](references/visual-craft.md): the build craft that DESIGN.md does not hold.

**Done when:** every rule and every craft check is a yes (or an explicit N/A), and the noun test passes for every collection.

## 9. Story

Add or update a colocated Storybook story for the new or touched surface. Follow the [storybook](../storybook/SKILL.md) skill.

**Done when:** a story exists for the visible state you shipped (empty, **loading**, error, populated — whichever you added). If the surface fetches, export `Loading` (or `Checking` / `Hydrating` when that is the real wait) with `delay("infinite")`.

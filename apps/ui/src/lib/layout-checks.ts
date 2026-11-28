/**
 * The deterministic layout checks of the screenshot capture
 * (scripts/ci/visual-capture.mjs). The capture calls `layoutProblems` in the
 * page of each story, after the screenshot of the end state. The browser
 * has the real layout, so these measurements are exact:
 *
 * - `overflow`: text that runs out of a box around it, or that a box clips
 *   with no ellipsis, and text of a dialog outside of the viewport.
 * - `axes`: the leading markers (icons, checkboxes, step markers) of the
 *   rows of one dialog or list that sit on almost the same vertical axis:
 *   their centers differ by more than 0.5 px and less than 8 px.
 * - `edges`: in one card, or in a stack of cards with the same width, the
 *   text lines or the trailing items sit on almost the same edge: two
 *   leading text lines 3 to 8 px apart, two trailing edges 3 to 12 px
 *   apart. A quiet button whose box sits on a line while its label does
 *   not. Fields that start on one edge and end on different edges.
 * - `wrap`: the short label of a button, a tab or a toolbar caption that
 *   wraps to a second line.
 * - `contrast`: text below WCAG AA contrast (the axe-core rule
 *   `color-contrast`).
 *
 * A small difference is the defect: two edges that are clearly apart (an
 * indent, a nested group) mark different roles. The left and right edges
 * of an icon are its ink, not the box of the `<svg>`; its center is the
 * center of its box, where the icon set centers the glyph.
 *
 * A story can accept a rule with a reason in `parameters.visual.allow`
 * (scripts/checks/visual.mjs). The fixture stories of
 * `layout-checks.stories.tsx` prove each rule.
 */
type LayoutRule = "overflow" | "axes" | "edges" | "wrap" | "contrast"

type LayoutProblem = {
  rule: LayoutRule
  /** The element: its tag, role or label, and the start of its text. */
  element: string
  /** What is wrong, with the measured numbers. */
  detail: string
}

/** The layout problems in `root`, without the rules of `skip`. */
export async function layoutProblems(
  root: Element,
  { skip = [] }: { skip?: readonly LayoutRule[] } = {},
): Promise<LayoutProblem[]> {
  return [
    ...(skip.includes("overflow") ? [] : overflowProblems(root)),
    ...(skip.includes("axes") ? [] : axisProblems(root)),
    ...(skip.includes("edges") ? [] : edgeProblems(root)),
    ...(skip.includes("wrap") ? [] : wrapProblems(root)),
    ...(skip.includes("contrast") ? [] : await contrastProblems(root)),
  ]
}

const px = (value: number) => `${Number(value.toFixed(1))} px`

/** A short name of an element for a problem message. */
function describe(element: Element): string {
  const role = element.getAttribute("role")
  const slot = element.getAttribute("data-slot")
  const label = element.getAttribute("aria-label")
  const text = (element.textContent ?? "").replace(/\s+/g, " ").trim()
  return [
    element.tagName.toLowerCase(),
    role && `[role=${role}]`,
    slot && `[data-slot=${slot}]`,
    label && `[aria-label="${label.slice(0, 40)}"]`,
    text && ` "${text.length > 48 ? `${text.slice(0, 48)}…` : text}"`,
  ]
    .filter(Boolean)
    .join("")
}

/** Visible to a user: rendered, not transparent, and not visually hidden. */
function visible(element: Element): boolean {
  if (
    !element.checkVisibility({
      opacityProperty: true,
      visibilityProperty: true,
    })
  )
    return false
  const style = getComputedStyle(element)
  const box = element.getBoundingClientRect()
  // The `sr-only` pattern: a 1 px box that clips its content.
  return (
    !(box.width <= 1 && box.height <= 1) &&
    style.clip === "auto" &&
    style.clipPath === "none"
  )
}

const scrolls = (value: string) => value === "auto" || value === "scroll"

// A dialog: also a modal of `Modal` (components/ui/Modal.tsx) with no
// `Dialog` in it.
const dialogs = "dialog, [role=dialog], [role=alertdialog], [data-slot=modal]"

/**
 * Text that runs out of a box, or that a box clips with no ellipsis: for
 * each text, the innermost box around it that does not hold it. The walk to
 * the outer boxes ends at an ellipsis or a line clamp (truncated on
 * purpose), at a scroll container (the user can scroll to the text), and
 * at a positioned layer (a badge or a popover sits outside of its parent on
 * purpose). The text of a dialog must also be in the viewport.
 */
function overflowProblems(root: Element): LayoutProblem[] {
  const problems: LayoutProblem[] = []
  const named = new Set<Element>()
  for (const { node, rects } of textRects(root)) {
    const parent = node.parentElement
    if (!parent || parent.closest("svg") || !visible(parent)) continue
    const text = {
      left: Math.min(...rects.map((rect) => rect.left)),
      right: Math.max(...rects.map((rect) => rect.right)),
      top: Math.min(...rects.map((rect) => rect.top)),
      bottom: Math.max(...rects.map((rect) => rect.bottom)),
    }
    // The line box of a font is taller than its glyphs: a small vertical
    // overflow (`leading-none`) shows no cut.
    const slack = Math.max(
      1,
      Number.parseFloat(getComputedStyle(parent).fontSize) / 4,
    )
    const found = boxAroundText(parent, text, slack)
    if (!found || named.has(found.box)) continue
    named.add(found.box)
    problems.push({
      rule: "overflow",
      element: describe(found.box),
      detail: found.detail,
    })
  }
  return problems
}

type Edges = { left: number; right: number; top: number; bottom: number }

/** The innermost box that does not hold the text, with the numbers. */
function boxAroundText(
  parent: Element,
  text: Edges,
  slack: number,
): { box: Element; detail: string } | undefined {
  for (
    let box: Element | null = parent;
    box && box !== document.body;
    box = box.parentElement
  ) {
    const style = getComputedStyle(box)
    if (style.display === "inline" || style.display === "contents") continue
    if (style.textOverflow === "ellipsis" || style.webkitLineClamp !== "none")
      return undefined
    const outer = box.getBoundingClientRect()
    const inner = {
      left: outer.left + box.clientLeft,
      top: outer.top + box.clientTop,
      right: outer.left + box.clientLeft + box.clientWidth,
      bottom: outer.top + box.clientTop + box.clientHeight,
    }
    const out = outside(text, inner, slack)
    const clips = style.overflowX !== "visible" || style.overflowY !== "visible"
    if (
      out &&
      !(out.horizontal ? scrolls(style.overflowX) : scrolls(style.overflowY))
    ) {
      // A box of 1 px (a visually hidden heading), and a clip that hides
      // all of the text (a collapsed panel), hide the text on purpose.
      const hidden =
        inner.right - inner.left <= 1 ||
        inner.bottom - inner.top <= 1 ||
        (clips && apart(text, inner))
      if (hidden || !seen(box, text)) return undefined
      return {
        box,
        detail: `text ${clips ? "is clipped" : "runs"} ${px(out.by)} past the ${out.edge} edge of its ${px(out.horizontal ? inner.right - inner.left : inner.bottom - inner.top)} ${out.horizontal ? "wide" : "high"} box`,
      }
    }
    if (box.matches(dialogs)) {
      const view = outside(
        text,
        {
          left: 0,
          top: 0,
          right: window.innerWidth,
          bottom: window.innerHeight,
        },
        slack,
      )
      if (view)
        return {
          box,
          detail: `dialog text is ${px(view.by)} past the ${view.edge} edge of the viewport`,
        }
    }
    if (scrolls(style.overflowX) || scrolls(style.overflowY)) return undefined
    // A positioned layer (a badge, a popover) can sit outside of its
    // parent on purpose, but not outside of its dialog, alert or card.
    if (style.position === "absolute" || style.position === "fixed") {
      const surface = box.parentElement?.closest(
        `${dialogs}, [role=alert], [data-slot=card]`,
      )
      const past =
        surface && outside(text, surface.getBoundingClientRect(), slack)
      return past && seen(surface, text)
        ? {
            box: surface,
            detail: `text of a positioned layer runs ${px(past.by)} past the ${past.edge} edge of ${describe(surface).split(" ")[0]}`,
          }
        : undefined
    }
  }
  return undefined
}

/**
 * False when no part of the text can show: it is outside of a clipping box
 * around `box` (with `self`, also `box` itself), or beside the viewport (a
 * pane that slides in).
 */
function seen(box: Element, text: Edges, self = false): boolean {
  if (text.right <= 0 || text.left >= window.innerWidth) return false
  for (
    let element = self ? box : box.parentElement;
    element && element !== document.documentElement;
    element = element.parentElement
  ) {
    const style = getComputedStyle(element)
    if (style.overflowX === "visible" && style.overflowY === "visible") continue
    if (apart(text, element.getBoundingClientRect())) return false
  }
  return true
}

/**
 * True when all of the text line is in the viewport at the side, and in
 * its element and each box around it that clips its content.
 */
function whole(element: Element, item: Edges): boolean {
  if (item.left < -1 || item.right > window.innerWidth + 1) return false
  // The element itself can clip its text too (`truncate`).
  for (
    let box: Element | null = element;
    box && box !== document.documentElement;
    box = box.parentElement
  ) {
    const style = getComputedStyle(box)
    if (style.overflowX === "visible" && style.overflowY === "visible") continue
    const area = box.getBoundingClientRect()
    if (
      item.left < area.left - 1 ||
      item.right > area.right + 1 ||
      item.top < area.top - 1 ||
      item.bottom > area.bottom + 1
    )
      return false
  }
  return true
}

/** True when the text and the box have no area in common. */
const apart = (text: Edges, box: Edges) =>
  text.right <= box.left ||
  text.left >= box.right ||
  text.bottom <= box.top ||
  text.top >= box.bottom

/** Each text node in `root` with text, and the boxes of its lines. */
function textRects(root: Element): { node: Text; rects: DOMRect[] }[] {
  const found: { node: Text; rects: DOMRect[] }[] = []
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!(node instanceof Text) || !node.textContent?.trim()) continue
    const range = document.createRange()
    range.selectNodeContents(node)
    const rects = [...range.getClientRects()].filter(
      (rect) => rect.width && rect.height,
    )
    if (rects.length) found.push({ node, rects })
  }
  return found
}

/** The edge of `box` that the text passes most, beyond the tolerance. */
function outside(text: Edges, box: Edges, slack: number) {
  const edges = [
    { edge: "left", by: box.left - text.left, horizontal: true },
    { edge: "right", by: text.right - box.right, horizontal: true },
    { edge: "top", by: box.top - text.top, horizontal: false },
    { edge: "bottom", by: text.bottom - box.bottom, horizontal: false },
  ].filter((item) => item.by > (item.horizontal ? 1 : slack))
  return edges.sort((a, b) => b.by - a.by)[0]
}

/** A small box at the start of a row: an icon, a checkbox, a step marker. */
type Marker = { element: Element; center: number }

function axisProblems(root: Element): LayoutProblem[] {
  const lists =
    "ul, ol, [role=list], [role=listbox], [role=grid], [role=menu], [role=tree]"
  // Each dialog is one scope; a list outside of a dialog is one too. A
  // scope in another scope belongs to the outer one.
  const scopes = [...root.querySelectorAll(`${dialogs}, ${lists}`)].filter(
    (scope) =>
      !scope.parentElement?.closest(dialogs) &&
      !scope.parentElement?.closest(lists),
  )
  const problems: LayoutProblem[] = []
  for (const scope of scopes) {
    if (!visible(scope)) continue
    // Markers in one panel: a box with its own border or fill (a bordered
    // list, a card, an alert) has its own axes. A list item with one marker
    // is a row of its column (a filled row, a selected item).
    const markers = leadingMarkers(scope)
    const panels = new Map<Element, Marker[]>()
    for (const marker of markers) {
      let panel = marker.element.parentElement ?? scope
      for (; panel !== scope; panel = panel.parentElement ?? scope) {
        const style = getComputedStyle(panel)
        const boxed =
          Number.parseFloat(style.borderLeftWidth) > 0 ||
          !["rgba(0, 0, 0, 0)", "transparent"].includes(style.backgroundColor)
        const holds = markers.filter((other) =>
          panel.contains(other.element),
        ).length
        const row = panel.matches(
          "li, [role=listitem], [role=option], [role=row], [role=menuitem], [role=treeitem]",
        )
        if (boxed && (holds > 1 || !row)) break
      }
      panels.set(panel, [...(panels.get(panel) ?? []), marker])
    }
    for (const markers of panels.values()) {
      markers.sort((a, b) => a.center - b.center)
      // One axis: markers whose centers are less than 8 px apart.
      const columns: Marker[][] = []
      for (const marker of markers) {
        const column = columns.at(-1)
        if (column && marker.center - (column.at(-1)?.center ?? 0) < 8)
          column.push(marker)
        else columns.push([marker])
      }
      for (const column of columns) {
        const centers = [
          ...new Set(column.map((marker) => Number(marker.center.toFixed(1)))),
        ]
        const spread = Math.max(...centers) - Math.min(...centers)
        if (spread <= 0.5) continue
        problems.push({
          rule: "axes",
          element: describe(scope),
          detail: `${column.length} leading markers sit on ${centers.length} near axes (center x ${centers.join(", ")}): the centers differ by ${px(spread)}. First: ${describe(column[0].element)}`,
        })
      }
    }
  }
  return problems
}

/**
 * The leading markers of the rows of `scope`: the first visible child of an
 * element, when it is a small box (6 to 40 px, with no text or a step
 * number), with more content to its right and no text to its left on its
 * line. A table cell, and an icon before a text field, are not markers.
 */
function leadingMarkers(scope: Element): Marker[] {
  const lines = textRects(scope).flatMap(({ rects }) => rects)
  const markers: Marker[] = []
  for (const row of scope.querySelectorAll("*")) {
    if (row instanceof SVGElement) continue
    const nodes = [...row.childNodes].filter((node) =>
      node.nodeType === Node.TEXT_NODE
        ? Boolean(node.textContent?.trim())
        : node instanceof Element && visible(node),
    )
    const [first, next] = nodes
    if (!(first instanceof Element) || !next) continue
    const box = first.getBoundingClientRect()
    if (
      box.width < 6 ||
      box.width > 40 ||
      box.height < 6 ||
      box.height > 40 ||
      !/^\d{0,2}$/.test((first.textContent ?? "").trim()) ||
      first.matches("td, th, [role=gridcell], [role=columnheader]")
    )
      continue
    // An icon in a field (a search icon) belongs to the field, not to a
    // column of rows.
    if (
      next instanceof Element &&
      next.matches("input, textarea, select, [role=textbox], [role=searchbox]")
    )
      continue
    const range = document.createRange()
    range.selectNode(next)
    if (range.getBoundingClientRect().left < box.right - 1) continue
    const textBefore = lines.some(
      (line) =>
        line.width > 0 &&
        line.right <= box.left + 1 &&
        line.top < box.bottom &&
        line.bottom > box.top,
    )
    if (textBefore) continue
    markers.push({ element: first, center: box.left + box.width / 2 })
  }
  // A marker in a marker (an icon in its tile) is one marker: the outer one.
  return markers.filter(
    (marker) =>
      !markers.some(
        (other) => other !== marker && other.element.contains(marker.element),
      ),
  )
}

/**
 * The drawn shape of an icon. An icon is drawn inside its `<svg>` box at an
 * inset that differs from icon to icon, so its ink is the bounds of the
 * shape plus half of its stroke. An image has its box.
 */
function ink(element: Element): Edges {
  const box = element.getBoundingClientRect()
  if (!(element instanceof SVGSVGElement)) return box
  const svg = element
  try {
    const shape = svg.getBBox()
    const matrix = svg.getScreenCTM()
    if (!matrix || !shape.width || !shape.height) return box
    const stroked = svg.querySelector("[stroke-width]") ?? svg
    const style = getComputedStyle(stroked)
    const half =
      style.stroke === "none"
        ? 0
        : (Number.parseFloat(style.strokeWidth) || 0) / 2
    return {
      left: matrix.a * (shape.x - half) + matrix.e,
      right: matrix.a * (shape.x + shape.width + half) + matrix.e,
      top: matrix.d * (shape.y - half) + matrix.f,
      bottom: matrix.d * (shape.y + shape.height + half) + matrix.f,
    }
  } catch {
    return box
  }
}

const clear = (color: string) =>
  color === "transparent" || /^rgba\(.*,\s*0\)$/.test(color)

/** A box that the user sees: a fill, or a border on all four sides. */
function boxed(element: Element): boolean {
  const style = getComputedStyle(element)
  if (!clear(style.backgroundColor)) return true
  return (["Top", "Right", "Bottom", "Left"] as const).every(
    (side) =>
      Number.parseFloat(style[`border${side}Width`]) > 0 &&
      !clear(style[`border${side}Color`]),
  )
}

// A region that has its own edges even with no box: the sidebar, a pane,
// a dialog, a menu.
const regions = `${dialogs}, nav, aside, main, header, [role=menu], [role=listbox], [role=tabpanel]`

/** An item of a card: a line of text, a marker (an icon), or a box. */
type Item = Edges & {
  kind: "text" | "marker" | "box"
  element: Element
  /** The card of the item. */
  card: Element
  /** A line of a text that has more than one line. */
  wrapped?: boolean
  /** The box of a text field. */
  field?: boolean
  /**
   * The center of an icon: the center of its box. An icon set draws each
   * glyph at the optical center of its box, so the ink can be off center.
   */
  center?: number
}

/**
 * The near-miss edges in each card. A card is a visible box or a region;
 * the items of a card are its text lines, its markers and the boxes in it
 * (a box is a card of its own too). Cards with the same width in one
 * parent card (a stack of cards) share their lines.
 */
function edgeProblems(root: Element): LayoutProblem[] {
  // The card of an element, or null for an element of a positioned layer
  // in its card (a label on a graph canvas, a badge on a corner): a layer
  // has no place on the lines of the card.
  const cardOf = (element: Element): Element | null => {
    for (
      let card: Element | null = element;
      card && card !== root;
      card = card.parentElement
    ) {
      if (visible(card) && (boxed(card) || card.matches(regions))) return card
      if (["absolute", "fixed"].includes(getComputedStyle(card).position))
        return null
    }
    return root
  }
  const items = new Map<Element, Item[]>()
  // An item out of the viewport at the side (a closed drawer) is not seen.
  // An item that a scroll box or a clip hides is not seen either. A line of
  // text must show in full (a line cut at the edge of a scroll box is not on
  // a line); an icon or a box may be cut by a pixel or two.
  const add = (card: Element | null, item: Omit<Item, "card">) => {
    if (
      !card ||
      !(item.kind === "text"
        ? whole(item.element, item)
        : seen(item.element, item, true))
    )
      return
    items.set(card, [...(items.get(card) ?? []), { ...item, card }])
  }

  // A table or a grid has columns, not the lines of a card.
  const cells = "td, th, [role=gridcell], [role=columnheader], [role=rowheader]"
  for (const { node, rects } of textRects(root)) {
    const parent = node.parentElement
    if (!parent || parent.closest(`svg, ${cells}`) || !visible(parent)) continue
    const tops = new Set(rects.map((rect) => Math.round(rect.top)))
    for (const rect of rects)
      add(cardOf(parent), {
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
        kind: "text",
        element: parent,
        wrapped: tops.size > 1,
      })
  }
  for (const element of root.querySelectorAll("*")) {
    if (!visible(element) || element.parentElement?.closest(`svg, ${cells}`))
      continue
    const box = element.getBoundingClientRect()
    const icon =
      (element instanceof SVGSVGElement ||
        element instanceof HTMLImageElement) &&
      box.width >= 6 &&
      box.width <= 40 &&
      box.height <= 40
    if (icon) {
      add(cardOf(element.parentElement ?? root), {
        ...ink(element),
        center: box.left + box.width / 2,
        kind: "marker",
        element,
      })
      continue
    }
    if (!boxed(element) || box.height > 64 || !element.parentElement) continue
    const field =
      box.width >= 120 &&
      Boolean(
        element.matches("input, textarea, select") ||
        element.querySelector("input, textarea, select"),
      ) &&
      !element.parentElement.closest("input, textarea, select")
    add(cardOf(element.parentElement), {
      left: box.left,
      right: box.right,
      top: box.top,
      bottom: box.bottom,
      kind: box.width <= 40 && box.height <= 40 ? "marker" : "box",
      element,
      field,
    })
  }

  // A stack of cards with the same width shares its lines.
  const scopes = new Map<string, { card: Element; items: Item[] }>()
  const ids = new Map<Element, number>()
  const id = (element: Element) => {
    if (!ids.has(element)) ids.set(element, ids.size)
    return ids.get(element)
  }
  for (const [card, cardItems] of items) {
    const box = card.getBoundingClientRect()
    const key =
      card === root || !boxed(card)
        ? `card ${id(card)}`
        : `stack ${id(cardOf(card.parentElement ?? root) ?? root)} ${Math.round(box.left)} ${Math.round(box.right)}`
    const scope = scopes.get(key) ?? { card, items: [] }
    scope.items.push(...cardItems)
    scopes.set(key, scope)
  }

  const problems: LayoutProblem[] = []
  for (const { card, items: scope } of scopes.values()) {
    const area = card.getBoundingClientRect()
    const row = (a: Edges, b: Edges) =>
      Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) >
      Math.min(a.bottom - a.top, b.bottom - b.top) / 2
    // A text line starts a row when nothing but a marker sits to its left,
    // and when its block does not center or right-align it. The text line
    // of the row is a label when a marker sits to its left.
    const before = (item: Item, other: Item) =>
      other !== item && other.right <= item.left + 1 && row(other, item)
    // A list item with a bullet or a number starts after its marker, which
    // is not an element.
    const listed = (item: Item) => {
      const entry = item.element.closest("li")
      return Boolean(entry && getComputedStyle(entry).listStyleType !== "none")
    }
    const leading = scope
      .filter(
        (item) =>
          // Prose that wraps (also with an indent) is not on a line: a
          // heading, a label or a one-line text shows the edge.
          item.kind === "text" &&
          !item.wrapped &&
          !alignment(item) &&
          !listed(item) &&
          !scope.some(
            (other) => other.kind !== "marker" && before(item, other),
          ),
      )
      .map((item) => ({
        ...item,
        label: scope.some((other) => before(item, other)),
      }))
    // A trailing item ends its row, starts in the right half of its card,
    // and stands apart from the item before it: a status, a link or a
    // button, not a line of prose or a chip in a row that wraps.
    const trailing = scope.filter(
      (item) =>
        !item.wrapped &&
        !item.field &&
        item.left >= area.left + area.width / 2 &&
        !(item.kind === "text" && alignment(item) === "center") &&
        !scope.some(
          (other) =>
            other !== item &&
            row(other, item) &&
            (other.left >= item.right - 1 ||
              (other.right <= item.left + 1 && item.left - other.right < 24)),
        ),
    )
    // A quiet button (no fill, no border) whose box sits on a line of the
    // card, but whose label is inside by the padding of the button: the
    // label misses the line that the other rows show. When the quiet
    // labels are more than the items on the line, the labels are the line,
    // and the edge rules below find the items that miss it.
    const reported = new Set<string>()
    const quiet = new Set<Item>()
    const quietLabels = (
      what: "starts" | "ends",
      items: Item[],
      edge: (item: Item) => number,
    ) => {
      // The line of a quiet button is a line of its own card.
      const hits = new Map<string, { item: Item; button: Element }[]>()
      for (const item of items) {
        const button = item.element.closest("button, [role=button]")
        if (!button || boxed(button) || item.card !== cardOf(button)) continue
        const box = button.getBoundingClientRect()
        const style = getComputedStyle(button)
        const side = what === "starts" ? box.left : box.right
        const padding = Number.parseFloat(
          what === "starts" ? style.paddingLeft : style.paddingRight,
        )
        const inset = Math.abs(edge(item) - side)
        if (inset < 3 || Math.abs(inset - padding) > 2) continue
        const key = `${ids.get(item.card) ?? id(item.card)} ${Math.round(side)}`
        hits.set(key, [...(hits.get(key) ?? []), { item, button }])
      }
      for (const labels of hits.values()) {
        const card = labels[0].item.card
        const box = labels[0].button.getBoundingClientRect()
        const at = Math.round(what === "starts" ? box.left : box.right)
        const line = items.filter(
          (other) =>
            other.card === card &&
            !other.element.closest("button, [role=button]") &&
            Math.abs(edge(other) - at) <= 1,
        )
        if (!line.length || labels.length > line.length) continue
        for (const { item } of labels) quiet.add(item)
        const [{ item, button }] = labels
        const inset = Math.round(Math.abs(edge(item) - at))
        problems.push({
          rule: "edges",
          element: describe(item.card),
          detail: `${labels.length === 1 ? `the label of a quiet button ${what}` : `the labels of ${labels.length} quiet buttons ${what.slice(0, -1)}`} ${px(inset)} ${what === "starts" ? "right" : "left"} of the line x ${at}; the box without a fill or a border sits on that line. Off the line: ${describe(button)}. On the line: ${describe(line[0].element)}`,
        })
      }
    }
    quietLabels(
      "starts",
      leading.filter((item) => !item.label),
      (item) => item.left,
    )
    quietLabels(
      "ends",
      trailing.filter((item) => item.kind !== "marker"),
      (item) => item.right,
    )
    const near = (
      what: string,
      all: Item[],
      edge: (item: Item) => number,
      most: number,
    ) => {
      const lines = cluster(
        all.filter((item) => !quiet.has(item)),
        edge,
      )
      for (let i = 1; i < lines.length; i++) {
        const [a, b] = [lines[i - 1], lines[i]]
        const apart = b.at - a.at
        // A difference under 3 px does not show.
        if (apart < 3 || apart > most) continue
        // Buttons that start on one edge (a column of left-aligned
        // buttons) end where their labels end.
        const starts = [...a.items, ...b.items].map((item) => item.left)
        if (
          what.startsWith("trailing") &&
          Math.max(...starts) - Math.min(...starts) <= 1
        )
          continue
        const key = `${what} ${a.at} ${b.at}`
        if (reported.has(key)) continue
        reported.add(key)
        // The line of more items is the line; on a tie, the line of the
        // first row.
        const top = (line: typeof a) =>
          Math.min(...line.items.map((item) => item.top))
        const [fewer, more] =
          a.items.length !== b.items.length
            ? a.items.length < b.items.length
              ? [a, b]
              : [b, a]
            : top(a) <= top(b)
              ? [b, a]
              : [a, b]
        problems.push({
          rule: "edges",
          element: describe(fewer.items[0].card),
          detail: `${what} sit on two near edges, x ${a.at} (${a.items.length}) and x ${b.at} (${b.items.length}): they differ by ${px(apart)}. Off the line: ${describe(fewer.items[0].element)}. On the line: ${describe(more.items[0].element)}`,
        })
      }
    }
    // The cards of a stack share the text line that starts their rows. A
    // label after an icon shares a line only with the rows of its group in
    // its card: a row that starts on a clearly different edge (a heading,
    // the start of another section) begins a new group.
    near(
      "leading text lines",
      leading.filter((item) => !item.label),
      (item) => item.left,
      8,
    )
    for (const one of new Set(leading.map((item) => item.card))) {
      const groups: Item[][] = [[]]
      for (const item of leading
        .filter((other) => other.card === one)
        .sort((a, b) => a.top - b.top)) {
        const group = groups.at(-1) ?? []
        const apart = group.every(
          (other) => Math.abs(other.left - item.left) > 8,
        )
        if (group.length && !item.label && apart) groups.push([item])
        else group.push(item)
      }
      for (const group of groups)
        near("leading text lines", group, (item) => item.left, 8)
    }
    near(
      "trailing texts",
      trailing.filter((item) => item.kind === "text"),
      (item) => item.right,
      12,
    )
    near(
      "trailing boxes",
      trailing.filter((item) => item.kind === "box"),
      (item) => item.right,
      12,
    )
    near(
      "trailing icons",
      trailing.filter((item) => item.kind === "marker"),
      (item) => item.center ?? (item.left + item.right) / 2,
      8,
    )
    // Fields that start on one edge end on one edge.
    for (const line of cluster(
      scope.filter((item) => item.field),
      (item) => item.left,
    )) {
      const ends = cluster(line.items, (item) => item.right)
      if (ends.length < 2) continue
      problems.push({
        rule: "edges",
        element: describe(card),
        detail: `${line.items.length} fields start at x ${line.at} and end at ${ends.length} edges (x ${ends.map((end) => end.at).join(", ")}). First: ${describe(ends[0].items[0].element)}`,
      })
    }
  }
  return problems
}

/**
 * Groups items whose edges are less than 1 px apart, from left to right.
 * `at` is the edge of the most items of the group.
 */
function cluster(items: Item[], edge: (item: Item) => number) {
  const sorted = [...items].sort((a, b) => edge(a) - edge(b))
  const groups: { at: number; items: Item[] }[] = []
  for (const item of sorted) {
    const group = groups.at(-1)
    if (group && edge(item) - edge(group.items.at(-1) ?? item) <= 1)
      group.items.push(item)
    else groups.push({ at: 0, items: [item] })
  }
  for (const group of groups) {
    const counts = new Map<number, number>()
    for (const item of group.items) {
      const at = Math.round(edge(item))
      counts.set(at, (counts.get(at) ?? 0) + 1)
    }
    group.at = [...counts].sort((a, b) => b[1] - a[1])[0][0]
  }
  return groups
}

/**
 * How a block aligns the text line when it does not start it at the left:
 * at the center or at the end of a box around it.
 */
function alignment(line: Item): "center" | "end" | undefined {
  for (
    let box: Element | null = line.element;
    box && box !== document.body;
    box = box.parentElement
  ) {
    const style = getComputedStyle(box)
    if (style.display === "inline" || style.display === "contents") continue
    const outer = box.getBoundingClientRect()
    const left =
      outer.left + box.clientLeft + Number.parseFloat(style.paddingLeft)
    const right =
      outer.left +
      box.clientLeft +
      box.clientWidth -
      Number.parseFloat(style.paddingRight)
    if (line.left - left <= 2) continue
    if (Math.abs((line.left + line.right) / 2 - (left + right) / 2) <= 1)
      return "center"
    if (Math.abs(line.right - right) <= 1) return "end"
    if (boxed(box)) return undefined
  }
  return undefined
}

/**
 * The label of a button or a tab that wraps: one text of at most four
 * words on two or more lines. A longer text (a choice with a sentence) may
 * wrap.
 */
function wrapProblems(root: Element): LayoutProblem[] {
  const controls =
    "button, [role=button], [role=tab], [role=radio], [role=menuitem], [role=option]"
  // The wrapped labels of one group of controls (a tab list, a toolbar)
  // are one problem.
  const groups = new Map<Element, { lines: number; label: string }[]>()
  // The text of one label is the text of one block: inline markup can split
  // it into more text nodes, and stacked blocks (a name over a path) are
  // separate texts that do not wrap.
  const blockOf = (element: Element) => {
    let block = element
    while (
      block !== root &&
      block.parentElement &&
      ["inline", "contents"].includes(getComputedStyle(block).display)
    )
      block = block.parentElement
    return block
  }
  const check = (owner: Element, texts: ReturnType<typeof textRects>) => {
    const blocks = new Map<Element, ReturnType<typeof textRects>>()
    for (const text of texts) {
      const parent = text.node.parentElement
      if (!parent || !visible(parent)) continue
      const block = blockOf(parent)
      blocks.set(block, [...(blocks.get(block) ?? []), text])
    }
    // A control with more than one block of text (a choice with a
    // sentence) may wrap.
    if (blocks.size !== 1) return
    const [shown] = blocks.values()
    const label = shown
      .map(({ node }) => node.textContent ?? "")
      .join("")
      .replace(/\s+/g, " ")
      .trim()
    // Pieces of one line (a bold word, inline code) start a few pixels
    // apart; a new line starts lower than that.
    const tops = shown
      .flatMap(({ rects }) => rects.map((rect) => rect.top))
      .sort((a, b) => a - b)
    const lines = tops.filter(
      (top, i) => i === 0 || top - tops[i - 1] > 4,
    ).length
    if (lines < 2 || label.split(" ").length > 4) return
    const group =
      owner.closest("[role=tablist], [role=radiogroup], [role=toolbar]") ??
      owner
    groups.set(group, [...(groups.get(group) ?? []), { lines, label }])
  }
  for (const control of root.querySelectorAll(controls)) {
    if (!visible(control) || control.parentElement?.closest(controls)) continue
    check(control, textRects(control))
  }
  // A caption in a toolbar, outside of its controls, is one line too.
  for (const toolbar of root.querySelectorAll("[role=toolbar]")) {
    if (!visible(toolbar)) continue
    for (const text of textRects(toolbar))
      if (!text.node.parentElement?.closest(controls)) check(toolbar, [text])
  }
  return [...groups].map(([group, wrapped]) => ({
    rule: "wrap" as const,
    element: describe(group),
    detail: `${wrapped.length === 1 ? "one label wraps" : `${wrapped.length} labels wrap`} to two or more lines in a ${px(group.getBoundingClientRect().width)} wide ${group.getAttribute("role") ?? "control"}: ${wrapped.map(({ label, lines }) => `"${label}" (${lines} lines)`).join(", ")}`,
  }))
}

async function contrastProblems(root: Element): Promise<LayoutProblem[]> {
  // Loaded on the first check, so that axe-core does not slow the start of
  // each story (a graph story renders by time).
  const { default: axe } = await import("axe-core")
  const options = {
    runOnly: { type: "rule" as const, values: ["color-contrast"] },
    resultTypes: ["violations" as const],
  }
  // The a11y addon of Storybook can still run axe after the story renders:
  // wait for it, at most 5 times 500 ms.
  let results
  for (let attempt = 1; !results; attempt++)
    results = await axe.run(root, options).catch(async (error: unknown) => {
      if (attempt === 5 || !String(error).includes("already running"))
        throw error
      await new Promise((resolve) => setTimeout(resolve, 500))
      return undefined
    })
  return results.violations.flatMap((violation) =>
    violation.nodes.map((node) => {
      const data: Record<string, unknown> = node.any[0]?.data ?? {}
      const text = (key: string) =>
        typeof data[key] === "string" || typeof data[key] === "number"
          ? String(data[key])
          : "?"
      const selector = node.target[0]
      const element =
        typeof selector === "string" ? document.querySelector(selector) : null
      return {
        rule: "contrast" as const,
        element: element ? describe(element) : String(node.target),
        detail: `contrast ${text("contrastRatio")}:1 is below ${text("expectedContrastRatio")} (${text("fgColor")} on ${text("bgColor")}, ${text("fontSize")})`,
      }
    }),
  )
}

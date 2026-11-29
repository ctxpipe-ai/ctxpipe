"use client"
import { IconChevronLeft, IconChevronRight } from "@tabler/icons-react"
import {
  CalendarGridHeader as AriaCalendarGridHeader,
  CalendarHeaderCell,
  Heading,
  useLocale,
} from "react-aria-components"

import { Button } from "@/components/ui/Button"

/**
 * The top row of a React Aria `Calendar` or `RangeCalendar`: the month between
 * the previous and next buttons. Put it in the calendar above the
 * `CalendarGrid`.
 */
export function CalendarHeader() {
  const { direction } = useLocale()

  return (
    <header className="flex items-center gap-1 pb-2 px-1 border-box">
      <Button variant="quiet" size="sm" slot="previous">
        {direction === "rtl" ? (
          <IconChevronRight aria-hidden />
        ) : (
          <IconChevronLeft aria-hidden />
        )}
      </Button>
      <Heading className="flex-1 font-sans font-semibold [font-variation-settings:normal] text-sm text-center mx-2 my-0 text-neutral-900 dark:text-neutral-200" />
      <Button variant="quiet" size="sm" slot="next">
        {direction === "rtl" ? (
          <IconChevronLeft aria-hidden />
        ) : (
          <IconChevronRight aria-hidden />
        )}
      </Button>
    </header>
  )
}

/**
 * The row of weekday names of a React Aria `CalendarGrid`, in small muted text.
 * Put it in the grid before the `CalendarGridBody`.
 */
export function CalendarGridHeader() {
  return (
    <AriaCalendarGridHeader>
      {(day) => (
        <CalendarHeaderCell className="text-xs font-medium text-muted-foreground">
          {day}
        </CalendarHeaderCell>
      )}
    </AriaCalendarGridHeader>
  )
}

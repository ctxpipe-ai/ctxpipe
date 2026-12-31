"use client"

import Link from "fumadocs-core/link"
import { useEffect, useRef, useState } from "react"

import {
  chooseConsent,
  syncConsent,
  type Choice,
  type ConsentState,
} from "@/lib/consent"

const privacyPolicy = "https://www.ctxpipe.ai/legal/privacy"

/** The bottom of each page, with the choice about analytics cookies (lib/consent.ts). */
export function DocsFooter() {
  const [consent, setConsent] = useState<ConsentState>("none")
  const reopened = useRef(false)
  const banner = useRef<HTMLElement>(null)
  const reopen = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    const sync = async () => {
      if (document.visibilityState === "hidden") return
      const next = await syncConsent()
      // A banner that the link opened stays open, for example after a look at the privacy policy.
      if (!reopened.current) setConsent(next)
    }
    void sync()
    // The choice can change on the website while this page is open, also in a second window.
    document.addEventListener("visibilitychange", sync)
    window.addEventListener("pageshow", sync)
    window.addEventListener("focus", sync)
    return () => {
      document.removeEventListener("visibilitychange", sync)
      window.removeEventListener("pageshow", sync)
      window.removeEventListener("focus", sync)
    }
  }, [])

  // The keyboard goes to the banner that the link opened, and comes back when the banner closes.
  useEffect(() => {
    if (!reopened.current) return
    if (consent === "open") banner.current?.focus()
    else {
      reopened.current = false
      reopen.current?.focus()
    }
  }, [consent])

  const choose = (choice: Choice) => {
    chooseConsent(choice)
    setConsent("closed")
  }

  return (
    <footer className="docs-footer">
      <Link href={privacyPolicy}>Privacy Policy</Link>
      {consent !== "none" && (
        <button
          ref={reopen}
          type="button"
          onClick={() => {
            reopened.current = true
            setConsent("open")
          }}
        >
          Analytics cookies
        </button>
      )}
      {consent === "open" && (
        <section
          ref={banner}
          tabIndex={-1}
          aria-labelledby="analytics-cookies-title"
          className="docs-consent"
        >
          <h2 id="analytics-cookies-title">Can we use analytics cookies?</h2>
          <p>
            Google Analytics cookies show us which pages people read. We set
            them only if you accept. See our{" "}
            <Link href={`${privacyPolicy}#cookies`}>privacy policy</Link>.
          </p>
          <div>
            <button type="button" onClick={() => choose("denied")}>
              Decline
            </button>
            <button type="button" onClick={() => choose("granted")}>
              Accept
            </button>
          </div>
        </section>
      )}
    </footer>
  )
}
